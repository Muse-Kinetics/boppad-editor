// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 KMI Music, Inc.

//
// firmwareUpdater.js
//
// Local-first, chunked BopPad firmware update.
//
// LOCAL-FIRST: the firmware payload and manifest are the copies bundled with
// the editor (webpack copies /firmware -> build/firmware). Nothing here needs a
// web connection to function; update *checks* against GitHub Releases are a
// separate, non-blocking concern. Loads go through XHR (not fetch) because the
// desktop app runs from file://, which the Fetch API cannot read.
//
// CHUNKED: the firmware .syx is split into its individual SysEx packets and
// sent one at a time with a between-chunk identity handshake, mirroring the
// hardware-validated firmware-tester protocol (see packages/boppad-js-api and
// 00_Firmware/BopPad/mk_firmware_tester). This replaces the previous single
// monolithic output.send() of the whole image.
//

import promiseEvent from './promiseEvent'
import { isConnected, recoverPorts } from './midi'
import webmidi from './webmidi'
import {
  sendChunkedFirmware,
  splitSysexMessages,
  validateFirmwarePackets,
  IDENTITY_REQUEST
} from 'boppad-js-api'

let firmwareState = {updating: false}, MIDI;

const FIRMWARE_MANIFEST = 'firmware/currentVersion.json'

// XHR loader that succeeds for both http(s) (status 200) and file:// (status
// 0), so the bundled firmware loads with no web connection in the desktop app.
function loadLocal(url, { json = false } = {}) {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest()
		// Cache-bust so a stale bundled file can't be served from disk cache;
		// a query string is harmless (ignored) on file://.
		const bust = (url.indexOf('?') === -1 ? '?' : '&') + 'v=' + Date.now()
		xhr.open('GET', url + bust, true)
		// 'arraybuffer' for .syx; plain text + manual JSON.parse for the manifest
		// (responseType 'json' can come back null over file:// on some builds).
		xhr.responseType = json ? 'text' : 'arraybuffer'
		xhr.onload = () => {
			const ok = xhr.status === 200 || xhr.status === 0 // file:// reports 0
			if(!ok) return reject(new Error(`Failed to load ${url} (HTTP ${xhr.status})`))
			if(json) {
				try {
					return resolve(JSON.parse(xhr.responseText))
				} catch(e) {
					return reject(new Error(`Invalid JSON in ${url}: ${e.message}`))
				}
			}
			return xhr.response
				? resolve(new Uint8Array(xhr.response))
				: reject(new Error(`Empty firmware file: ${url}`))
		}
		xhr.onerror = () => reject(new Error(`Network error loading ${url}`))
		xhr.send()
	})
}

// Never send on a port whose open() has not resolved: Chromium segfaults in MIDIOutput::DidOpen.
function openPort(port, label) {
	if(!port || typeof port.open !== 'function') return Promise.resolve(port)
	if(port.connection === 'open') return Promise.resolve(port)
	return port.open().then(() => port, err => {
		console.warn(`>> firmware: ${label || 'port'}.open() failed`, err)
		return port
	})
}

export default function updater(midi) {
	MIDI = webmidi(midi)

	return function(deviceName){
		let input = MIDI.getInput(deviceName),
				output = MIDI.getOutput(deviceName),
				device = {
					name: deviceName.toLowerCase(),
					data: {},
					id: [],
					sysex: { 'bootloader': [], 'firmware': [] },
					firmwarePackets: []
				},
				bootloaderState = false,
				bootloaderMode = false

		const alreadyInBootloader = () => document.body.dataset.connected === 'bootloader'

		firmwareState.updating = true
		$(document).trigger('resetpresetcounter')

		// check if device is connected
		if(!isConnected()) {
			console.log(`BopPad is ${alreadyInBootloader() ? 'in bootloader mode' : 'not connected'}`)

			if(!alreadyInBootloader()){
				// Half connected after a hot-plug: this document has the device's input and not its output, so
				// isConnected() is false with the hardware sitting right there. Get the ports, then update.
				const stranded = [deviceName, deviceName + ' Bootloader'].find(halfConnected)
				if(stranded){
					// If this reloads instead, it never resolves and the update resumes in the new document.
					reacquirePorts(STAGE_START, stranded).then(ok => { if(ok) globalThis.FWU(deviceName) })
					return
				}
				// genuinely nothing attached: nothing to update
				firmwareState.updating = false
				return
			}
			bootloaderMode = true
		}

		// Overlay up before the first byte: entering the bootloader can cost a reconnect.
		showFirmwareDialog()
		setDialogLabel('Preparing firmware transfer…')

		// LOCAL-FIRST: always load the bundled manifest + firmware.
		loadLocal(FIRMWARE_MANIFEST, { json: true })
			.then( data => device.data = data )
			// read the running firmware version (skip if already in bootloader)
			.then( async () => {
				if(!alreadyInBootloader()){
					console.log('>> -> send: requestID')
					await Promise.all([openPort(output, 'device output'), openPort(input, 'device input')])
					output.send(device.data.firmware.requestID)
					return promiseEvent(input, 'midimessage')
				}
				return null
			})
			.then( message => {
				if(!alreadyInBootloader() && message && message.data){
					device.id = message.data
					formatVersion(device.id, device.data.firmware.versionBytes)
				}
				return true
			})
			// load the bundled bootloader-enter command + firmware image
			.then( () => {
				console.log('>> <- load bundled firmware (bootloader + image)')
				return Promise.all([
					loadLocal(device.data.firmware.bootloader.enterBootloaderCommandUrl),
					loadLocal(device.data.firmware.url)
				])
			})
			.then( sysex => {
				device.sysex.bootloader = sysex[0]
				device.sysex.firmware = sysex[1]

				// Pre-flight: split + validate the image BEFORE touching the device,
				// so a corrupt/wrong .syx fails loudly instead of mid-flash.
				const { packets } = splitSysexMessages(device.sysex.firmware)
				validateFirmwarePackets(packets)
				device.firmwarePackets = packets
				console.log(`>> * firmware: ${packets.length} chunk(s) parsed from bundled image`)
				return device.sysex
			})
			// enter the bootloader (skip if already there)
			.then( async sysex => {
				if(!alreadyInBootloader()){
					console.log('>> -> send: enter bootloader')
					await openPort(output, 'device output')
					output.send(sysex.bootloader)

					// Comes back as "<device> Bootloader". Wait on the input: it is the half that always enumerates.
					await pollPort(deviceName + ' Bootloader', 'input', true, 20000)

					// On Windows the matching output often never joins this document's list; see reacquirePorts.
					if(!await waitForOutput(deviceName + ' Bootloader')){
						return reacquirePorts(STAGE_SEND_FIRMWARE, deviceName + ' Bootloader')
					}
				}
				return true
			})
			// send the firmware image, chunked, to the bootloader
			.then( async () => {
				bootloaderState = true
				updateStatus(bootloaderState)

				const bootOutput = MIDI.getOutput(deviceName + ' Bootloader')
				const bootInput = MIDI.getInput(deviceName + ' Bootloader', false)

				// Between-chunk identity handshake — the reliability strategy the
				// KMI bootloader supports (see boppad-js-api). BopPad uses a SEPARATE
				// bootloader port (unlike K-Board, which stays on one port), so the
				// freshly-enumerated bootloader input must be explicitly opened and
				// listened on with a persistent onmidimessage — a just-appeared Web
				// MIDI input often won't deliver until opened. Degrade to paced-only
				// chunking if there's no bootloader input port at all.
				// Both opens are AWAITED: firing 500+ chunks at a still-opening output crashes the renderer.
				if(!bootOutput) throw new Error('bootloader output port never appeared')
				await Promise.all([
					openPort(bootOutput, 'bootloader output'),
					openPort(bootInput, 'bootloader input')
				])

				let identityHandshake = null
				if(bootInput && bootOutput) {
					let pendingResolve = null
					// Persistent property-style handler (no per-wait attach/detach race).
					bootInput.onmidimessage = e => {
						const d = e.data
						console.log('>> firmware: bootloader input msg', d ? d.length : 0, (d && d.length) ? '0x' + d[0].toString(16) : '')
						if(d && d[0] === 0xF0 && pendingResolve) {
							const resolve = pendingResolve; pendingResolve = null; resolve(true)
						}
					}

					identityHandshake = {
						sendRequest: () => {
							console.log('>> firmware: -> identity request to bootloader')
							bootOutput.send(IDENTITY_REQUEST)
						},
						waitForReply: (ms) => new Promise(resolve => {
							pendingResolve = resolve
							window.setTimeout(() => {
								if(pendingResolve === resolve) { pendingResolve = null; resolve(false) }
							}, ms)
						})
					}
				} else {
					console.warn('>> firmware: no bootloader input port — sending with paced chunking (no between-chunk ack)')
				}

				console.log('>> -> send: firmware (chunked)', identityHandshake ? 'with handshake' : 'paced-only')
				await sendChunkedFirmware({
					packets: device.firmwarePackets,
					send: packet => bootOutput.send(packet),
					identityHandshake,
					onProgress: updateProgress,
					validate: false, // already validated pre-flight
					options: { chunkAckTimeoutMs: 5000 } // match K-Board's proven timeout
				})

				// The reboot out of the bootloader is another re-enumeration, so wait on the input, then the output.
				await pollPort(deviceName, 'input', true, 30000)
				if(!await waitForOutput(deviceName)){
					return reacquirePorts(STAGE_VERIFY, deviceName)
				}
				return true
			})
			// verify the device rebooted out of the bootloader
			.then( async () => {
				console.log('>> * device: requestID (verify)')
				const vOut = MIDI.getOutput(deviceName), vIn = MIDI.getInput(deviceName)
				await Promise.all([openPort(vOut, 'device output'), openPort(vIn, 'device input')])
				vOut.send(device.data.firmware.requestID)
				return promiseEvent(vIn, 'midimessage')
			})
			.then( message => {
				const modeByte = device.data.firmware.bootloader.modeByte
				bootloaderState = !!message.data[modeByte]

				if(!bootloaderState){
					updateStatus(bootloaderState)
					firmwareState.updating = false
					firmwareDialogComplete()

					console.log('>> !! update complete !!')

					$(document).trigger('firmwareupdatecomplete', [globalThis.BOPPAD_EDITOR_VERSION, globalThis.BOPPAD_EDITOR_VERSION, true])
					if(bootloaderMode) $(document).trigger('postbootloadermodesetup')
					if(globalThis.BOPPAD_UPGRADING) {
						globalThis.BOPPAD_UPGRADING = false;
						// reload editor
						window.location.reload();
					}
				} else {
					console.warn('firmware update did not complete — device still in bootloader')
				}
			})
			.catch( err => {
				firmwareState.updating = false
				console.error('>> firmware update failed:', err)
				let status = $('.updating-status')
				status.text('firmware update failed')
				window.setTimeout(() => status.text(''), 5000)
				firmwareDialogError(err && err.message)
				$(document).trigger('firmwareupdatefailed', [err && err.message])
			})
	}
}

function updateStatus(bootloader = false){
	console.log('>> * device: bootloader mode:', bootloader)
	let c = document.querySelector('.container'),
			status = $('.updating-status')
	if(bootloader){
		c.classList.add('bootloader')
		$('.status-bar').addClass('firmware')
		status.text('updating firmware...')
		showFirmwareDialog()
	} else {
		c.classList.remove('bootloader')
		$('.status-bar').removeClass('firmware')
		status.text('firmware updated!')
		var fw = document.querySelector('.firmware button').disabled = false
		window.setTimeout(() => status.text(''), 3000)
	}
}

// --- Firmware-update dialog: greyed-out overlay + progress popup, mirroring
// the K-Board editor's device-sync firmware UI. ---
let fwDialogEl = null

function firmwareProgressLabel(progress){
	if(!progress) return 'Preparing firmware transfer…'
	if(progress.error) return progress.error
	if(progress.totalChunks > 0){
		return progress.percent >= 100
			? 'Waiting for device restart…'
			: `Sending chunk ${progress.sentChunks} of ${progress.totalChunks}`
	}
	return 'Preparing firmware transfer…'
}

function showFirmwareDialog(){
	if(fwDialogEl) return
	fwDialogEl = document.createElement('div')
	fwDialogEl.className = 'firmware-update-overlay'
	fwDialogEl.innerHTML =
		'<div class="firmware-update-message">' +
			'<div class="firmware-update-title">Firmware Updating…</div>' +
			'<div class="firmware-update-progress-label">Preparing firmware transfer…</div>' +
			'<div class="firmware-update-progress"><div class="firmware-update-progress-bar"></div></div>' +
			'<div class="firmware-update-progress-meta">0 / 0 bytes</div>' +
		'</div>'
	document.body.appendChild(fwDialogEl)
}

function setDialogLabel(text){
	showFirmwareDialog()
	const label = fwDialogEl.querySelector('.firmware-update-progress-label')
	if(label) label.textContent = text
}

// Reflect chunked-send progress in the overlay dialog.
function updateProgress(progress){
	showFirmwareDialog()
	const percent = (progress && typeof progress.percent === 'number') ? progress.percent : 0
	fwDialogEl.querySelector('.firmware-update-progress-label').textContent = firmwareProgressLabel(progress)
	fwDialogEl.querySelector('.firmware-update-progress-bar').style.width = percent + '%'
	fwDialogEl.querySelector('.firmware-update-progress-meta').textContent =
		(progress && progress.totalBytes > 0) ? `${progress.sentBytes} / ${progress.totalBytes} bytes` : '0 / 0 bytes'
}

function addFirmwareDoneButton(){
	if(!fwDialogEl || fwDialogEl.querySelector('.firmware-update-done')) return
	const btn = document.createElement('button')
	btn.className = 'firmware-update-done'
	btn.textContent = 'Done'
	btn.addEventListener('click', hideFirmwareDialog)
	fwDialogEl.querySelector('.firmware-update-message').appendChild(btn)
}

function firmwareDialogComplete(){
	showFirmwareDialog()
	fwDialogEl.classList.remove('is-error')
	fwDialogEl.classList.add('is-complete')
	fwDialogEl.querySelector('.firmware-update-title').textContent = 'Firmware Updated'
	fwDialogEl.querySelector('.firmware-update-progress-label').textContent = 'Your BopPad is up to date.'
	fwDialogEl.querySelector('.firmware-update-progress-bar').style.width = '100%'
	fwDialogEl.querySelector('.firmware-update-progress-meta').textContent = ''
	addFirmwareDoneButton()
	window.setTimeout(hideFirmwareDialog, 6000) // auto-dismiss fallback
}

function firmwareDialogError(message){
	showFirmwareDialog()
	fwDialogEl.classList.remove('is-complete')
	fwDialogEl.classList.add('is-error')
	fwDialogEl.querySelector('.firmware-update-title').textContent = 'Firmware Update Failed'
	fwDialogEl.querySelector('.firmware-update-progress-label').textContent = message || 'The update did not complete.'
	fwDialogEl.querySelector('.firmware-update-progress-meta').textContent = ''
	addFirmwareDoneButton()
}

function hideFirmwareDialog(){
	if(fwDialogEl && fwDialogEl.parentNode) fwDialogEl.parentNode.removeChild(fwDialogEl)
	fwDialogEl = null
}

function formatVersion(id, versionBytes = []){
	let availableVersion = id.slice(versionBytes[0], versionBytes[2] + 1).join('.')
	console.log('>> * firmware available', availableVersion)
	return availableVersion
}

function updateVersionDisplay(log = false){
	let firmwareVersion = globalThis.BOPPAD_FIRMWARE_VERSION,
			editorVersion = globalThis.BOPPAD_EDITOR_VERSION

	document.querySelector('.firmware-version .version').textContent = firmwareVersion
	document.querySelector('.editor-version .version').textContent = editorVersion
	document.title = 'BopPad Editor | v.' + editorVersion + ', Firmware: v.' + firmwareVersion

	if(log) console.log(`>> versions updated: firmwareVersion ${firmwareVersion}, editorVersion: ${editorVersion}`)
}

function pollPort(device, type, doesExist = true, timeoutMs = 0){
	console.log('>> searching for', device, type, 'stopping when', (doesExist) ? 'connected': 'disconnected')
	return new Promise((accept, reject) => {
		const started = Date.now()
		let exists = false, poll = window.setInterval(() => {
			exists = (type === 'input') ? !!MIDI.getInput(device, false) : !!MIDI.getOutput(device, false)

			if(doesExist === exists) {
				clearInterval(poll);
				return accept(true)
			}
			// Never poll forever: a port that is never coming has to surface as a failed update.
			if(timeoutMs > 0 && Date.now() - started > timeoutMs){
				clearInterval(poll)
				reject(new Error(`${device} ${type} did not ${doesExist ? 'appear' : 'disappear'} within ${timeoutMs}ms`))
			}
		}, 250)
	})
}

// Short, non-fatal wait for an output port: a missing output is a condition we recover from.
function waitForOutput(device, graceMs = 4000){
	return pollPort(device, 'output', true, graceMs).then(() => true, () => false)
}

// A re-enumeration can leave this document without the output port it needs (midi.js says why), so
// stages park, reacquire, and resume.
const STAGE_KEY = '_boppadfwstage_'
const STAGE_START = 'start'
const STAGE_SEND_FIRMWARE = 'send-firmware'
const STAGE_VERIFY = 'verify'

// True when this document has a device's MIDI input but not its output: present and unreachable.
function halfConnected(device){
	return !!MIDI.getInput(device, false) && !MIDI.getOutput(device, false)
}

// Take a new MIDI session, which comes with a freshly enumerated port list; midi.js says why.
// Safe mid-update: the ports in this chain are proxies, and later stages re-read MIDI.getOutput.
async function reacquirePorts(stage, device){
	console.warn(`>> firmware: ${device} output never enumerated in this document`)
	setDialogLabel('Reconnecting to BopPad…')

	const state = await recoverPorts()
	if(state && MIDI.getOutput(device, false)){
		console.log(`>> firmware: ${device} output reacquired (connected=${state})`)
		return true
	}

	// Last resort: drop the document, which rebuilds the port list too, and resume on the other side.
	console.warn('>> firmware: a new MIDI session did not bring the port back, reloading')
	try {
		sessionStorage.setItem(STAGE_KEY, stage)
	} catch(e) {
		// No sessionStorage means no resume, so fail loudly rather than reload into a forgetful editor.
		throw new Error(`cannot resume the update after reconnect: ${e.message}`)
	}
	window.location.reload()
	// The document is going away; this chain must not continue.
	return new Promise(() => {})
}

// Called once per load, after midi.js knows what is connected.
function resumeFirmwareUpdate(deviceName){
	let stage = null
	try { stage = sessionStorage.getItem(STAGE_KEY) } catch(e) { return false }
	if(!stage) return false
	try { sessionStorage.removeItem(STAGE_KEY) } catch(e) { /* best effort */ }

	const connected = document.body.dataset.connected

	// Parked before anything was sent, so just start the update in this document, which has both ports.
	if(stage === STAGE_START){
		if(connected !== 'true' && connected !== 'bootloader'){
			const why = 'BopPad did not reconnect, so the firmware update could not start. Unplug it, plug it back in, and try again.'
			console.warn('>> firmware:', why)
			firmwareState.updating = false
			firmwareDialogError(why)
			$(document).trigger('firmwareupdatefailed', [why])
			return false
		}
		console.log('>> firmware: resuming after reconnect: starting the update')
		firmwareState.updating = true
		showFirmwareDialog()
		setDialogLabel('Reconnected. Starting firmware update…')
		globalThis.FWU(deviceName)
		return true
	}

	if(stage === STAGE_SEND_FIRMWARE){
		if(connected !== 'bootloader'){
			// Say so: a silent return looks exactly like an ordinary launch, and the device wants an image.
			const why = `BopPad did not come back in bootloader mode (${connected}), so the update could not continue.`
			console.warn('>> firmware:', why)
			firmwareState.updating = false
			firmwareDialogError(why)
			$(document).trigger('firmwareupdatefailed', [why])
			return false
		}
		console.log('>> firmware: resuming after reconnect: sending the image to the bootloader')
		firmwareState.updating = true
		showFirmwareDialog()
		setDialogLabel('Reconnected. Sending firmware…')
		globalThis.FWU(deviceName)
		return true
	}

	if(stage === STAGE_VERIFY){
		console.log('>> firmware: resuming after reconnect: verifying')
		verifyAfterReacquire(deviceName)
		return true
	}

	return false
}

// The tail of the update, run in the document that finally has the output port.
function verifyAfterReacquire(deviceName){
	showFirmwareDialog()
	setDialogLabel('Verifying…')

	const out = MIDI.getOutput(deviceName), inp = MIDI.getInput(deviceName)
	if(!out || !inp){
		firmwareState.updating = false
		firmwareDialogError('BopPad did not reconnect after the update.')
		$(document).trigger('firmwareupdatefailed', ['BopPad did not reconnect after the update.'])
		return
	}

	loadLocal(FIRMWARE_MANIFEST, { json: true })
		.then( async data => {
			await Promise.all([openPort(out, 'device output'), openPort(inp, 'device input')])
			console.log('>> * device: requestID (verify)')
			out.send(data.firmware.requestID)
			const message = await promiseEvent(inp, 'midimessage')
			if(!message || !message.data) throw new Error('no identity reply from BopPad after the update')
			if(message.data[data.firmware.bootloader.modeByte]) throw new Error('BopPad is still in bootloader mode')

			firmwareState.updating = false
			updateStatus(false)
			firmwareDialogComplete()
			console.log('>> !! update complete !!')
			$(document).trigger('firmwareupdatecomplete', [globalThis.BOPPAD_EDITOR_VERSION, globalThis.BOPPAD_EDITOR_VERSION, true])
		})
		.catch( err => {
			firmwareState.updating = false
			console.error('>> firmware verify failed:', err)
			firmwareDialogError(err && err.message)
			$(document).trigger('firmwareupdatefailed', [err && err.message])
		})
}

export { firmwareState, updateVersionDisplay, resumeFirmwareUpdate }
