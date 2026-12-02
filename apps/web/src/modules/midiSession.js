// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 KMI Music, Inc.

//
// midiSession.js
//
// The editor's MIDI session lives in a child frame (midi-frame.html), and this
// module is the editor's side of it: an object shaped like a MIDIAccess, whose
// ports are shaped like MIDIPorts, backed by messages to that frame.
//
// WHY THE FRAME: Chromium's Windows MIDI backend enumerates devices once per
// device-change event and never retries, which its own source admits ("This
// method may run before internal MIDI device lists that Windows manages were
// updated", media/midi/midi_manager_win.cc). A device that re-enumerates on USB
// registers its input endpoint and its output endpoint a moment apart, so that
// single look can catch the input and miss the output, and the editor is left
// seeing a BopPad it cannot send to. Windows has both ports the whole time;
// only the cached list is wrong. That list belongs to a MIDI manager in the
// browser process which is rebuilt only when its last client goes away, and a
// document cannot drop its own MIDI session, because Blink keeps a MIDIAccess
// alive for the life of its document (measured: releasing every reference and
// collecting does not help). Replacing a frame does work, so the session lives
// in one and recreate() swaps it, leaving the editor and everything unsaved in
// it untouched.
//
// Nothing here is Windows-specific or desktop-specific: the same path runs in
// the browser build, which has no other way out of this.
//

const FRAME_SRC = 'midi-frame.html'
const READY_TIMEOUT_MS = 10000

let session = null

// A MIDIPort, as far as the rest of the editor is concerned; the real one is in the frame.
class SessionPort extends EventTarget {
	constructor(info, owner){
		super()
		this._owner = owner
		this._onmidimessage = null
		this.describe(info)
	}

	describe(info){
		this.id = info.id
		this.name = info.name
		this.type = info.type
		this.state = info.state
		this.connection = info.connection
		this.manufacturer = info.manufacturer
		this.version = info.version
	}

	open(){
		return this._owner.request('open', {id: this.id}).then(result => {
			if(result.connection) this.connection = result.connection
			return this
		})
	}

	close(){
		return this._owner.request('close', {id: this.id}).then(result => {
			if(result.connection) this.connection = result.connection
			return this
		})
	}

	send(data, timestamp){
		this._owner.send(this.id, data, timestamp)
	}

	// Web MIDI opens an input implicitly when something wants its messages.
	addEventListener(type, listener, options){
		if(type === 'midimessage') this._owner.listen(this.id)
		return super.addEventListener(type, listener, options)
	}

	get onmidimessage(){ return this._onmidimessage }

	set onmidimessage(listener){
		if(this._onmidimessage) super.removeEventListener('midimessage', this._onmidimessage)
		this._onmidimessage = listener
		if(listener) this.addEventListener('midimessage', listener)
	}

	dispatch(type, extras){
		const event = new Event(type)
		if(extras) Object.assign(event, extras)
		this.dispatchEvent(event)
		return event
	}
}

// A MIDIAccess, as far as the rest of the editor is concerned. The maps are mutated in place.
class SessionAccess extends EventTarget {
	constructor(owner){
		super()
		this._owner = owner
		this.inputs = new Map()
		this.outputs = new Map()
		this.sysexEnabled = true
	}
}

class MidiSession {
	constructor(){
		this.frame = null
		this.access = null
		// Port proxies by id, including ports that have gone away: the editor may still hold one.
		this.ports = new Map()
		this.pending = new Map()
		this.nextRequest = 1
		this.onMessage = this.onMessage.bind(this)
	}

	start(){
		return new Promise((resolve, reject) => {
			this.access = new SessionAccess(this)
			this.ready = {resolve, reject}

			window.addEventListener('message', this.onMessage)

			const frame = document.createElement('iframe')
			frame.title = 'BopPad MIDI session'
			// No allow attribute on purpose: an explicit allow="midi" resolves 'src' against the frame's opaque file:// origin, which blocks MIDI outright.
			frame.setAttribute('aria-hidden', 'true')
			frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden;left:-9999px'
			frame.src = FRAME_SRC
			this.frame = frame
			document.body.appendChild(frame)

			this.readyTimer = window.setTimeout(() => {
				this.settle(null, new Error(`the MIDI session frame (${FRAME_SRC}) did not start within ${READY_TIMEOUT_MS}ms`))
			}, READY_TIMEOUT_MS)
		})
	}

	settle(access, error){
		window.clearTimeout(this.readyTimer)
		const ready = this.ready
		this.ready = null
		if(!ready) return
		if(error) ready.reject(error)
		else ready.resolve(access)
	}

	stop(){
		window.removeEventListener('message', this.onMessage)
		for(const [, pending] of this.pending) pending.reject(new Error('the MIDI session was closed'))
		this.pending.clear()
		// Dropping the frame is what releases the MIDI session.
		if(this.frame && this.frame.parentNode) this.frame.parentNode.removeChild(this.frame)
		this.frame = null
	}

	post(message){
		if(!this.frame || !this.frame.contentWindow) return false
		this.frame.contentWindow.postMessage(message, '*')
		return true
	}

	request(type, body){
		return new Promise((resolve, reject) => {
			const rid = this.nextRequest++
			this.pending.set(rid, {resolve, reject})
			if(!this.post(Object.assign({t: type, rid}, body))){
				this.pending.delete(rid)
				reject(new Error('the MIDI session frame is gone'))
			}
		})
	}

	send(id, data, timestamp){
		// The frame has its own time origin, so send a delay from now instead of a timestamp.
		let delay = 0
		if(typeof timestamp === 'number'){
			delay = Math.max(0, timestamp - window.performance.now())
		}
		this.post({t: 'send', id, data, delay})
	}

	listen(id){
		this.post({t: 'listen', id})
	}

	port(info){
		let port = this.ports.get(info.id)
		if(port) port.describe(info)
		else {
			port = new SessionPort(info, this)
			this.ports.set(info.id, port)
		}
		return port
	}

	// Mirror the frame's port list. Disconnected ports leave the maps, as in a real MIDIAccess.
	applyPorts(list){
		const seen = {input: new Set(), output: new Set()}
		for(const info of list){
			const port = this.port(info)
			const map = info.type === 'input' ? this.access.inputs : this.access.outputs
			map.set(port.id, port)
			seen[info.type].add(port.id)
		}
		for(const [type, map] of [['input', this.access.inputs], ['output', this.access.outputs]]){
			for(const id of [...map.keys()]) if(!seen[type].has(id)) map.delete(id)
		}
	}

	onMessage(event){
		// Only our own frame may speak for the MIDI session.
		if(!this.frame || event.source !== this.frame.contentWindow) return
		const message = event.data
		if(!message || typeof message.t !== 'string') return

		switch(message.t){
			case 'ready':
				this.applyPorts(message.ports)
				this.settle(this.access)
				return

			case 'failed':
				this.settle(null, new Error(message.error || 'the MIDI session frame could not get MIDI access'))
				return

			case 'statechange': {
				const port = this.port(message.port)
				this.applyPorts(message.ports)
				port.dispatch('statechange', {port})
				const event = new Event('statechange')
				event.port = port
				this.access.dispatchEvent(event)
				return
			}

			case 'midimessage': {
				const port = this.ports.get(message.id)
				if(port) port.dispatch('midimessage', {data: message.data})
				return
			}

			case 'result': {
				const pending = this.pending.get(message.rid)
				if(!pending) return
				this.pending.delete(message.rid)
				if(message.ok) pending.resolve(message)
				else pending.reject(new Error(message.error || 'the MIDI session frame refused'))
				return
			}

			case 'warn':
				console.warn('>> midi session:', message.message, message.id || '')
				return
		}
	}
}

// Start the editor's MIDI session. Resolves with something MIDIAccess-shaped.
function createMidiSession(){
	if(session) session.stop()
	session = new MidiSession()
	return session.start()
}

// Throw the session away and take a new one, with a freshly enumerated port list.
function recreateMidiSession(){
	if(!session) return createMidiSession()
	session.stop()
	session = null
	// Let the browser process notice its last MIDI client has gone before the next one asks.
	return new Promise(resolve => window.setTimeout(resolve, 600)).then(createMidiSession)
}

export { createMidiSession, recreateMidiSession }
