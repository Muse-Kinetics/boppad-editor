// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 KMI Music, Inc.

// vendor
import { omit } from 'lodash'
import isElectron from 'is-electron'

// modules
import { getCurrent, resetDevicePresetArray } from './presetHandler'
import getCurrentVersion from './checkFirmware'
import { getSysex, presetUpdate, soloModline } from './jsonSysex'
import makePreset from "./presetFromSysex";
import { getMidiPorts } from "./utilitiesMIDI";
import messages from './messages'
import { messageTypes } from './modline'
import updater, { firmwareState, resumeFirmwareUpdate } from './firmwareUpdater'
import webmidi from './webmidi'
import { createMidiSession, recreateMidiSession } from './midiSession'
import { buildLoadCheck, importRebuild } from './presetHandler'
import { activateQuadrant } from './quadrant'
import { clearSetUpdate } from './keyboard'
import { setUserTable } from './userCurves'
import reporter from './reporter'

let midi, deviceName = 'BopPad',
		devicePresets, FWU, MIDI

let soloSet = [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0], activeSolo = ''

let firstConnection = true, bootloaderMode = false, inputConnection, outputConnection,
		delayTime = (isElectron() && navigator.platform == 'Win32') ? 1000 : 0

// Web MIDI Access
if('requestMIDIAccess' in navigator){
	/*
		query this before sysex send
		navigator.permissions.query({name:'midi'}).then(permission => console.log('permission', permission.state))
	*/
	try {
		// The session lives in a child frame so it can be replaced without reloading; see midiSession.js.
		createMidiSession().then(success, failure);
	} catch(err) {
		throw 'Something went wrong while connecting to BopPad, please refresh ' + err;
	}
} else {
	console.warn("Your browser doesn't support the Web MIDI API");
	alert("This browser doesn't currently support WebMIDI, please use Chrome, Opera, or Brave")
	document.querySelector('.status-bar').classList.add('no-webmidi')
}

function success(midiAccess){
	setupMidiAccess(midiAccess)

	setTimeout(() => {
		checkConnection().then(status => {
			if(status.every(item => !!item)){
				document.body.dataset.connected = true
				// Properly connected, so a hot-plug recovery that got us here is finished.
				clearRecoveryMark()

				$(document).trigger('webmidiready')
				console.log(`>> webmidi: ready, ports: ${status.join(',')}`);
				if(firstConnection) setPortHandlers(deviceName)
				// A firmware update that reloaded to reacquire its ports picks up here.
				resumeFirmwareUpdate(deviceName)
			} else {
				checkConnection('BopPad Bootloader').then(status => {
					if(status.every(item => !!item)){
						document.body.dataset.connected = 'bootloader'
						console.warn('BopPad is in Bootloader Mode, please update firmware')
						document.querySelector('.status-bar').classList.add('bootloader')
						bootloaderMode = true
						firstConnection = false
						resumeFirmwareUpdate(deviceName)
					} else {
						document.body.dataset.connected = false
						console.warn('please connect a BopPad')
						firstConnection = false
						// Answer a parked firmware stage here too, or it fires on some later, unrelated reconnect.
						resumeFirmwareUpdate(deviceName)

						$(document).trigger('webmidiready')
						console.log(`>> webmidi: ready, ports: ${status.join(',')}`);
						if(firstConnection) setPortHandlers(deviceName)
					}
				})

			}

		})
	}, delayTime)

	// setup listeners for MIDI and device events
	console.log('>> setup listeners')
	setupListeners()
}

// Wire up a MIDIAccess: the first one and every one taken afterwards, in exactly one place.
function setupMidiAccess(midiAccess){
	midi = midiAccess

	// setup web midi
	MIDI = webmidi(midi, globalThis.BOPPAD_BETA)
	const getOutput = MIDI.getOutput
	MIDI.getOutput = (device, report) => {
		const port = getOutput(device, report)
		return device === deviceName ? sendWhenOpen(port) : port
	}
	window.midi = midi
	// setup statechange handler
	midi.addEventListener('statechange', deviceSetup)

	// setup firmware updater
	FWU = updater(midi)

	// set to global for usage in Electron
	globalThis.FWU = FWU
}

// Electron 28's Chromium can segfault flushing sends queued on a still-opening output (MIDIOutput::DidOpen).
function sendWhenOpen(port){
	if(!port || port.sendWhenOpen) return port
	const send = port.send.bind(port)
	port.send = (data, timestamp) => {
		if(port.connection === 'open') return send(data, timestamp)
		port.open().then(() => send(data))
	}
	port.sendWhenOpen = true
	return port
}

//
// Recovering from a device that re-enumerates on USB
//
// Chromium's Windows MIDI backend enumerates devices when its MIDI manager is
// built, and after that only when Windows reports a device change. It looks
// exactly once per event and never retries: see the TODO in Chromium's
// media/midi/midi_manager_win.cc, "This method may run before internal MIDI
// device lists that Windows manages were updated... we may want to retry device
// check later". A device re-enumerating on USB, which is all a hot-plug is,
// registers its input endpoint and its output endpoint a moment apart, so that
// single look can catch the input and miss the output. The editor is then left
// able to see the BopPad and unable to send to it, which is why an unplug and
// replug left it dead until it was restarted.
//
// The list stays wrong for as long as that MIDI manager lives, and the manager
// outlives any one client. Windows has both ports the whole time (rtmidi's
// midiprobe lists them, and a newly launched editor sees them), every new MIDI
// client in the process is handed the same cached list, and asking for MIDI
// access again returns it unchanged. Only a newly built manager enumerates
// correctly, and it is built once the previous one's last client has gone.
//
// So the editor does not hold the MIDI session itself: it lives in a child frame
// (see midiSession.js), which the editor can replace to get a correct port list
// while keeping its own document, and everything unsaved in it, intact.
// Reloading the renderer gets a correct list too, and costs the user that work,
// so it is kept as a last resort only.
//
const HOTPLUG_GRACE_MS = 2500
const RECOVERY_KEY = '_boppadhotplug_'
let hotplugTimer = null, recovering = false

// Take a new MIDI session and resync connection state. Returns the new data-connected value.
async function recoverPorts(){
	if(recovering) return false
	recovering = true
	try {
		let access
		try {
			access = await recreateMidiSession()
		} catch(err) {
			console.error('>> midi: could not take a new MIDI session', err)
			return false
		}
		setupMidiAccess(access)
		restoreThruPorts()
		return await refreshConnectionState()
	} finally {
		recovering = false
	}
}

// The thru ports belong to the old session, so rebuild the list and restore the chosen port by name.
function restoreThruPorts(){
	const chosen = (globalThis.boppadthru && globalThis.boppadthru !== 'none')
		? globalThis.boppadthru.name
		: null

	globalThis.midithruports = getMidiPorts(midi, () => console.log('getMIDIPorts callback'))
	if(!chosen) return

	const restored = globalThis.midithruports.find(port => port.value === chosen)
	globalThis.boppadthru = window.boppadthru = restored ? restored.port : 'none'
	if(!restored) console.warn(`>> midi: MIDI thru port "${chosen}" did not come back`)
}

async function refreshConnectionState(){
	let status = await checkConnection()
	if(status.every(item => !!item)){
		document.body.dataset.connected = true
		document.querySelector('.status-bar').classList.remove('bootloader')
		deviceConnected()
		updateConnectionUI(true)
		attachDevicePortHandlers()
		return 'true'
	}
	status = await checkConnection(deviceName + ' Bootloader')
	if(status.every(item => !!item)){
		document.body.dataset.connected = 'bootloader'
		document.querySelector('.status-bar').classList.add('bootloader')
		return 'bootloader'
	}
	document.body.dataset.connected = false
	updateConnectionUI(false)
	return 'false'
}

// A reconnecting device whose output never arrived. Give it a moment, then rebuild the port list.
function scheduleHotplugRecovery(){
	if(hotplugTimer || recovering || firmwareState.updating) return
	hotplugTimer = window.setTimeout(async () => {
		hotplugTimer = null
		// The firmware updater handles its own re-enumerations while it runs.
		if(firmwareState.updating || !MIDI) return
		// Nothing to recover unless the device is here and half connected.
		if(!MIDI.getInput(deviceName, false) || MIDI.getOutput(deviceName, false)) return

		console.warn(`>> midi: ${deviceName} reconnected without its output port, taking a new MIDI session`)
		const state = await recoverPorts()

		if(state === 'true'){
			console.log('>> midi: reconnected')
			$(document).trigger('requestdevicepresets')
			$(document).one('devicepresetsready', () => $(document).trigger('requestid'))
			return
		}
		if(state === 'bootloader'){
			console.warn('BopPad is in Bootloader Mode, please update firmware')
			return
		}

		// Last resort: dropping the document rebuilds the port list too, but costs whatever is unsaved.
		if(recoveredRecently()){
			console.error(`>> midi: ${deviceName} is still missing its output port; unplug it and plug it back in`)
			return
		}
		console.warn('>> midi: a new MIDI session did not bring the output port back, reloading')
		try { sessionStorage.setItem(RECOVERY_KEY, String(Date.now())) } catch(e) { /* best effort */ }
		window.location.reload()
	}, HOTPLUG_GRACE_MS)
}

function recoveredRecently(graceMs = 30000){
	let at = null
	try { at = sessionStorage.getItem(RECOVERY_KEY) } catch(e) { return false }
	return !!at && (Date.now() - Number(at)) < graceMs
}

// Cleared once properly connected again, so the next reconnect is free to recover in its turn.
function clearRecoveryMark(){
	try { sessionStorage.removeItem(RECOVERY_KEY) } catch(e) { /* best effort */ }
}

function deviceSetup(e){
	if(e.port.name !== deviceName) return
	setPortHandlers(e)
	// get all available device ports
	globalThis.midithruports = getMidiPorts(midi, () => console.log('getMIDIPorts callback'));
	// On Windows a reconnecting device's output often never joins this list; see scheduleHotplugRecovery.
	if(e.port.state === 'connected') scheduleHotplugRecovery()
}

function setupListeners(){
	// this checks firmware version & sets globalThis.BOPPAD_FIRMWARE_VERSION, depracate in favor of FWU
	$(document).on('requestid', requestID)
	$(document).on('requestdevicepresets', requestDevicePresets)
	$(document).on('presetsimported', importRebuild)
	$(document).on('requestusertables', requestUserTables)
	$(document).one('editorready', () => firstConnection = false);
	$(document).one('postbootloadermodesetup', postBootloaderModeSetup);
}

function setPortHandlers(e){
	if(typeof e === 'string'){
		// firstConnection
		attachDevicePortHandlers()

		$(document).trigger('requestdevicepresets')
	} else { // reconnections
		if(firstConnection || firmwareState.updating) return;
		// console.log('\n',(e.port.state === 'connected') ? 'reconnection' : 'disconnection', e.port.name, e.port.type, e.port.state)
		if(e.port.state === 'connected'){
			switch (e.port.type) {
				case 'input':
					if(e.port.connection === 'closed') {
						// console.log('<<>> input closed')
						MIDI.getInput(deviceName).addEventListener('midimessage', onMIDIMessage)
					} else if(e.port.connection === 'open'){
						// this gets called on reconnection after successfull inital connection
						// console.log('<<>> input open')
					} else if(e.port.connection === 'pending'){
						// console.log('<<>> input pending')
					}
					break;
				case 'output':
				if(e.port.connection === 'closed') {
					// console.log('<<>> output closed')
					MIDI.getOutput(deviceName).addEventListener('statechange', portStatus)

					checkConnection().then(status => {
						if(status.every(item => !!item)){
							document.body.dataset.connected = true
							$(document).trigger('requestdevicepresets');
							$(document).one('devicepresetsready', () => $(document).trigger('requestid'));
						} else {
							document.body.dataset.connected = false
						}
					})
				} else if(e.port.connection === 'open'){
					// this gets called on reconnection after successfull inital connection
					// console.log('<<>> output open')
					if(outputConnection === 'pending') {
						$(document).trigger('requestdevicepresets');
						$(document).one('devicepresetsready', () => $(document).trigger('requestid'));
					}
				} else if(e.port.connection === 'pending'){
					// console.log('<<>> output pending')
				}
				// break; // fall through
				default:

			}
		} else if(e.port.state === 'disconnected'){
			// console.log('<<-- disconnect', e.port.type, e.port.state, e.port.connection)
			if(e.port.type === 'input') inputConnection = e.port.connection
			if(e.port.type === 'output') outputConnection = e.port.connection
		}
	}
}

// Listen on whichever device ports are current: a reconnecting device arrives as new port objects.
function attachDevicePortHandlers(){
	const input = MIDI.getInput(deviceName, false),
			output = MIDI.getOutput(deviceName, false)

	if(!input || !output) return false

	input.addEventListener('midimessage', onMIDIMessage)
	input.addEventListener('statechange', portStatus)
	output.addEventListener('statechange', portStatus)
	return true
}

// enable / disable UI based off device connection
function updateConnectionUI(connectionStatus){
	$('.prefs button[data-action="firmware"').attr('disabled', !connectionStatus)
	$('.prefs select[name="midithru"]').attr('disabled', !connectionStatus)
	$('#sendpreset').attr('disabled', !connectionStatus)
}

function portStatus(e){ // this gets called on disconnect and reconnect
	let p = e.port, s = p.state, type = p.type, connection = p.connection;
	// console.log('type', type, 'connection', connection)
	if(s == 'connected'){
		deviceConnected(type);
	} else {
		deviceDisconnected(type);
	}
	// called on reconnection || firstConnection
	checkConnection().then(status => {
		const connectionStatus = status.every( item => !!item)
		document.body.dataset.connected = connectionStatus

		updateConnectionUI(connectionStatus)

		// A reconnect that only brought back the input leaves the editor unable to send; see scheduleHotplugRecovery.
		if(!connectionStatus && s === 'connected') scheduleHotplugRecovery()
	})
}

function deviceConnected(type){
	// $(document).trigger('connected', [type]);
	$('#boppad').addClass('connected');
	$('.status-bar').addClass('connected');
}

function deviceDisconnected(type){
	// $(document).trigger('disconnected', [type]);
	$('#boppad').removeClass('connected');
	$('.status-bar').removeClass('connected');
}

function onMIDIMessage(event){
	let data = event.data

	switch (data.length) {
		case 522: // fw 3.x 531 - 9
			makePreset(data);
			break;

		case 506: // fw 2.x; 515 - 9
			makePreset(data);
			break;

		case 154:
			setUserTable(data);
			break;

		case 19:
			getCurrentVersion(data);
			break;

		default:
			reporter(messageTypes, data);
			window._debug && console.log(
				String.fromCharCode("9836"),
				"data",
				data,
				"channel",
				data[0] & 0xf
			);
  	}
	
	  // midi thru
	try {
		if (globalThis.boppadthru && globalThis.boppadthru !== 'none') {
			globalThis.boppadthru.send(data)
		}
	} catch(e) {
		console.error('>> BopPad Editor: unable to connect to Thru port', e)
	}
}

function sendSysex(options) { // type: [preset, partial, table]
	let defaults = {'type': 'preset', 'item': [], 'preset_num': 0, 'compare': false, 'time': 0},
			preset, message

	options = Object.assign({}, defaults, options)

	if(options.type == 'preset'.toLowerCase()){
		preset = Object.assign({}, getCurrent(options.compare), {'preset_num': +options.preset_num})
		message = getSysex(omit(preset, 'name'));
		// console.log('>> -> message (full)', 'length', message.length, ...message);
		if(globalThis._debug === 'message') console.log('>> -> message (full)', 'length', message.length);
	} else if(options.type == 'partial'.toLowerCase() && options.item.length == 2){
		message = presetUpdate(options.item);
		if(globalThis._debug === 'message') console.log('>> -> message (update)', ...message);
	} else if(options.type == 'table'.toLowerCase()){
			message = options.item
			// console.log('>> -> message (table)', ...message);
	} else {
		console.warn('preset could not be sent')
	}

	if(isConnected() && message){
		MIDI.getOutput(deviceName).send(message);
		if(globalThis._debug === 'message') console.log('>> preset message sent:', (message.length > 19) ? 'full/table': 'update')
	} else {
		console.warn('preset could not be sent')
	}
}

function setSolo(quadrant, modline){
	let index = getIndex(quadrant, modline),
			message

	soloSet[index] = (soloSet[index] == 0) ? 1 : 0;

	activeSolo = `${quadrant}:${modline}:${index}`

	message = soloModline(soloSet)

	if(isConnected() && message) {
		MIDI.getOutput(deviceName).send(message, window.performance.now());
		console.log('>> solo message sent: quadrant ' + quadrant + ' modline ' + modline)
	} else {
		console.warn('solo could not be set')
	}
}

function resetSolo(){
	if(!!activeSolo) {
		let [quadrant, modline] = activeSolo.split(':')

		setSolo(quadrant, modline)

		activeSolo = ''
	}

	$('button.solo').each(function(index, el) {
		$(el).removeClass('active')
	});
}

function getIndex(quadrant, modline){
	let quads = ['a', 'b', 'c', 'd'],
			quadIndex = quads.indexOf(quadrant.toLowerCase()),
			quadMultiplier = 6

	return quadIndex * 6 + modline - 1
}

function requestID(){
	if(isConnected()) {
		console.log('>> send -> request ID');
		MIDI.getOutput(deviceName).send(messages.request_id);
	}
}

function requestDevicePresets(selectedState = false){
	if(isConnected()) {
		console.log('>> send -> request device presets');
		resetDevicePresetArray();
		$(document).trigger('resetpresetcounter')
		MIDI.getOutput(deviceName).send(messages.preset_download_all);
	}

	if(!firstConnection) $(document).one('devicepresetsready', () => {
		// if previous device connection
		if(inputConnection && outputConnection){
			rebuildPresets(selectedState)
			// send default preset on device reconnection
			sendSysex({type:'preset'});
		}
	});
}

function rebuildPresets(selectedState = false){
	console.log('>> rebuilding presets')
	// build menu
	buildLoadCheck(selectedState)
	// activate quadrant
	activateQuadrant();
	// update keyboard
	clearSetUpdate();
}

function requestUserTables(){
	if(isConnected()) {
		console.log('>> send -> request user tables');
		MIDI.getOutput(deviceName).send(messages['user_table_all'], window.performance.now())
	} else {
		// get from local storage

	}
}

function checkConnection(device = deviceName){
	return Promise.all([
		inputConnected(device),
		outputConnected(device)
	]).catch(reason => console.log('>> connection', reason))
}

function isConnected(){
	return (document.body.dataset.connected === 'true') ? true : false
}

function inputConnected(device = deviceName){
	return new Promise((resolve, reject) => {
		(MIDI.getInput(device) && MIDI.getInput(device).state === 'connected') ? resolve(true) : resolve(false);
	})

}
function outputConnected(device = deviceName){
	return new Promise((resolve, reject) => {
		(MIDI.getOutput(device) && MIDI.getOutput(device).state === 'connected') ? resolve(true) : resolve(false);
	})
}

function postBootloaderModeSetup(){
	checkConnection().then(status => {
		if(status.every(item => !!item)){
			document.body.dataset.connected = true
			document.querySelector('.status-bar').classList.remove('bootloader')
			bootloaderMode = true

			$(document).trigger('webmidiready')
			console.log(`>> webmidi: ready, ports: ${status.join(',')}`);
			// set handlers
			setPortHandlers(deviceName)
			// update icon
			deviceConnected()
		}
	})

}

function failure(err){
	console.warn('MIDI Access failed ', err);
}

function updateFirmware(){
	console.log('update firmware')
	FWU(deviceName)
}

export { sendSysex, setSolo, resetSolo, requestDevicePresets, rebuildPresets, devicePresets, checkConnection, isConnected, updateFirmware, recoverPorts }
