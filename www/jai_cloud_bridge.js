// ============================================================================
// FILE: jai_cloud_bridge.js
// CORE: JAI V4 Fail-Safe Gemini Cloud Bridge ('Kore' WAV + Web Audio AnalyserNode)
// ============================================================================
// - Routes authenticated cloud queries to /api/gemini requesting voice 'Kore'
// - Streams/decodes audio/wav (or raw Gemini 24kHz PCM wrapped as RIFF WAV)
//   through Web Audio API AnalyserNode, driving --voice-energy & .eq-bar live
// - Transitions cleanly with ZERO error popups to JaiVerseVoiceEngine
//   (speechSynthesis) on fallbackToOffline: true, HTTP 402/429, 401/403,
//   unauthenticated state, local static preview, or offline mode.
// ============================================================================

(function (global) {
    'use strict';

    const DEFAULT_ENDPOINT = '/api/gemini';
    const DEFAULT_VOICE = 'Kore';
    const DEFAULT_MODEL = 'gemini-1.5-flash';
    const REQUEST_TIMEOUT_MS = 9000;
    const EQ_WAVE_WEIGHTS = [0.18, 0.32, 0.58, 0.88, 1.25, 1.55, 1.55, 1.25, 0.88, 0.58, 0.32, 0.18];

    let audioCtx = null;
    let activeSource = null;
    let activeAnalyser = null;
    let activeGain = null;
    let activeRafId = null;
    let isPlayingWav = false;
    let isPausedWav = false;
    let activePlaybackEndResolver = null;

    function safeReadStorage(key) {
        try {
            if (global.localStorage) {
                const val = global.localStorage.getItem(key);
                if (val) return val;
            }
            if (global.sessionStorage) {
                const sVal = global.sessionStorage.getItem(key);
                if (sVal) return sVal;
            }
        } catch (_) {
            // Ignore file:// or sandboxed storage restrictions
        }
        return null;
    }

    function getAuthToken() {
        if (typeof global.JAI_AUTH_TOKEN === 'string' && global.JAI_AUTH_TOKEN.trim()) {
            return global.JAI_AUTH_TOKEN.trim();
        }
        if (typeof global.JAI_FIREBASE_ID_TOKEN === 'string' && global.JAI_FIREBASE_ID_TOKEN.trim()) {
            return global.JAI_FIREBASE_ID_TOKEN.trim();
        }
        const stored =
            safeReadStorage('jai_auth_token') ||
            safeReadStorage('jai_cloud_token') ||
            safeReadStorage('jai_session_token');
        if (stored && stored.trim()) {
            return stored.trim();
        }
        try {
            if (global.localStorage) {
                for (let i = 0; i < global.localStorage.length; i++) {
                    const k = global.localStorage.key(i);
                    if (k && k.startsWith('firebase:authUser:')) {
                        const parsed = JSON.parse(global.localStorage.getItem(k) || '{}');
                        const token = parsed && parsed.stsTokenManager && parsed.stsTokenManager.accessToken;
                        if (token) return token;
                    }
                }
            }
        } catch (_) {
            // Ignore storage scan errors
        }
        return null;
    }

    function isAuthenticated() {
        if (global.JAI_CLOUD_AUTHENTICATED === true) return true;
        if (getAuthToken()) return true;
        try {
            if (global.firebase && typeof global.firebase.auth === 'function') {
                const user = global.firebase.auth().currentUser;
                if (user) return true;
            }
        } catch (_) {
            // Ignore if Firebase SDK is absent
        }
        return false;
    }

    function isLocalStaticHost() {
        const proto = (global.location && global.location.protocol) || '';
        const host = ((global.location && global.location.hostname) || '').toLowerCase();
        if (proto === 'file:') return true;
        if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '0.0.0.0') return true;
        if (host.endsWith('.ts.net')) return true;
        return false;
    }

    function base64ToUint8Array(b64Input) {
        const stripped = String(b64Input || '')
            .replace(/^data:[^;]+;base64,/i, '')
            .replace(/\s+/g, '');
        const binaryString = global.atob(stripped);
        const len = binaryString.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            bytes[i] = binaryString.charCodeAt(i);
        }
        return bytes;
    }

    function hasRiffWavHeader(bytes) {
        return (
            bytes &&
            bytes.byteLength >= 44 &&
            bytes[0] === 0x52 && // 'R'
            bytes[1] === 0x49 && // 'I'
            bytes[2] === 0x46 && // 'F'
            bytes[3] === 0x46    // 'F'
        );
    }

    function wrapPcm16AsWav(pcmBytes, sampleRate) {
        const rate = Number(sampleRate) || 24000;
        const numChannels = 1;
        const bitsPerSample = 16;
        const byteRate = (rate * numChannels * bitsPerSample) / 8;
        const blockAlign = (numChannels * bitsPerSample) / 8;
        const dataSize = pcmBytes.byteLength;
        const buffer = new ArrayBuffer(44 + dataSize);
        const view = new DataView(buffer);

        const writeAscii = (offset, str) => {
            for (let i = 0; i < str.length; i++) {
                view.setUint8(offset + i, str.charCodeAt(i));
            }
        };

        writeAscii(0, 'RIFF');
        view.setUint32(4, 36 + dataSize, true);
        writeAscii(8, 'WAVE');
        writeAscii(12, 'fmt ');
        view.setUint32(16, 16, true);          // Subchunk1Size (PCM)
        view.setUint16(20, 1, true);           // AudioFormat (1 = Linear PCM)
        view.setUint16(22, numChannels, true);
        view.setUint32(24, rate, true);
        view.setUint32(28, byteRate, true);
        view.setUint16(32, blockAlign, true);
        view.setUint16(34, bitsPerSample, true);
        writeAscii(36, 'data');
        view.setUint32(40, dataSize, true);

        new Uint8Array(buffer, 44).set(pcmBytes);
        return buffer;
    }

    function normalizeToWavArrayBuffer(rawSource, mimeType) {
        let bytes = null;
        if (rawSource instanceof ArrayBuffer) {
            bytes = new Uint8Array(rawSource);
        } else if (ArrayBuffer.isView(rawSource)) {
            bytes = new Uint8Array(rawSource.buffer, rawSource.byteOffset, rawSource.byteLength);
        } else if (typeof rawSource === 'string' && rawSource.trim()) {
            bytes = base64ToUint8Array(rawSource);
        }
        if (!bytes || bytes.byteLength === 0) return null;

        if (hasRiffWavHeader(bytes)) {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        }

        const mime = String(mimeType || '').toLowerCase();
        if (mime.includes('pcm') || mime.includes('l16') || !mime || mime.includes('wav')) {
            const rateMatch = mime.match(/rate=(\d+)/);
            const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
            return wrapPcm16AsWav(bytes, sampleRate);
        }

        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }

    function applyDomVoiceTelemetry(energy, freqData) {
        const clamped = Math.max(0, Math.min(1, energy || 0));
        global.jaiVoiceEnergy = clamped;

        const formatted = clamped.toFixed(3);
        const avatarCard = global.document && global.document.getElementById('avatar-gesture-card');
        if (avatarCard) {
            avatarCard.style.setProperty('--voice-energy', formatted);
        }
        const activeSkin = global.document && global.document.querySelector('.skin-layer.active');
        if (activeSkin) {
            activeSkin.style.setProperty('--voice-energy', formatted);
            activeSkin.classList.toggle('speaking', clamped > 0.015 || isPlayingWav);
        }

        const bars = global.document && global.document.querySelectorAll('.eq-bar');
        if (bars && bars.length > 0) {
            bars.forEach((bar, idx) => {
                if (!isPlayingWav && clamped === 0) {
                    bar.style.transform = 'scaleY(1)';
                    return;
                }
                let binNorm = clamped;
                if (freqData && freqData.length > 0) {
                    // Sample human vocal formant bins (approx 100 Hz - 3.6 kHz)
                    const binIndex = Math.min(freqData.length - 1, 2 + idx * 3);
                    binNorm = (freqData[binIndex] / 255) * 0.75 + clamped * 0.25;
                }
                const weight = EQ_WAVE_WEIGHTS[idx] || 1;
                const scale = 1 + binNorm * weight * 1.75;
                bar.style.transform = `scaleY(${Math.max(1, scale).toFixed(3)})`;
            });
        }
    }

    function ensureAudioContext() {
        const AudioContextCtor = global.AudioContext || global.webkitAudioContext;
        if (!AudioContextCtor) return null;
        if (!audioCtx || audioCtx.state === 'closed') {
            audioCtx = new AudioContextCtor();
        }
        return audioCtx;
    }

    function stopAudio() {
        if (activeRafId !== null) {
            global.cancelAnimationFrame(activeRafId);
            activeRafId = null;
        }
        isPlayingWav = false;
        isPausedWav = false;

        if (activeSource) {
            try {
                activeSource.onended = null;
                activeSource.stop(0);
                activeSource.disconnect();
            } catch (_) {
                // Already stopped
            }
            activeSource = null;
        }
        if (activeGain) {
            try { activeGain.disconnect(); } catch (_) {}
            activeGain = null;
        }
        if (activeAnalyser) {
            try { activeAnalyser.disconnect(); } catch (_) {}
            activeAnalyser = null;
        }

        applyDomVoiceTelemetry(0, null);
        const activeSkin = global.document && global.document.querySelector('.skin-layer.active');
        if (activeSkin) {
            activeSkin.classList.remove('speaking');
        }

        if (typeof global.syncFemaleStageVideo === 'function') {
            try { global.syncFemaleStageVideo(); } catch (_) {}
        }

        if (typeof activePlaybackEndResolver === 'function') {
            const resolve = activePlaybackEndResolver;
            activePlaybackEndResolver = null;
            resolve({ played: true, stoppedEarly: true });
        }
    }

    async function pauseAudio() {
        if (!audioCtx || !isPlayingWav || isPausedWav) return false;
        try {
            await audioCtx.suspend();
            isPausedWav = true;
            applyDomVoiceTelemetry(0, null);
            return true;
        } catch (_) {
            return false;
        }
    }

    async function resumeAudio() {
        if (!audioCtx || !isPlayingWav || !isPausedWav) return false;
        try {
            await audioCtx.resume();
            isPausedWav = false;
            return true;
        } catch (_) {
            return false;
        }
    }

    async function playWavAudio(rawAudioSource, options) {
        const opts = options || {};
        stopAudio();

        const ctx = ensureAudioContext();
        if (!ctx) {
            return { played: false, fallbackToOffline: true, reason: 'web_audio_unavailable' };
        }

        try {
            if (ctx.state === 'suspended') {
                await ctx.resume();
            }

            const wavBuffer = normalizeToWavArrayBuffer(rawAudioSource, opts.mimeType || 'audio/wav');
            if (!wavBuffer) {
                return { played: false, fallbackToOffline: true, reason: 'empty_audio_buffer' };
            }

            const decodedBuffer = await ctx.decodeAudioData(wavBuffer.slice(0));
            const source = ctx.createBufferSource();
            const analyser = ctx.createAnalyser();
            const gainNode = ctx.createGain();

            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.78;

            const volumeEl = global.document && global.document.getElementById('volume');
            const volumeVal = volumeEl ? parseFloat(volumeEl.value) : 1.0;
            gainNode.gain.value = Number.isFinite(volumeVal) ? Math.max(0, Math.min(1, volumeVal)) : 1.0;

            source.buffer = decodedBuffer;
            source.connect(gainNode);
            gainNode.connect(analyser);
            analyser.connect(ctx.destination);

            activeSource = source;
            activeAnalyser = analyser;
            activeGain = gainNode;
            isPlayingWav = true;
            isPausedWav = false;

            if (typeof global.syncFemaleStageVideo === 'function') {
                try { global.syncFemaleStageVideo(); } catch (_) {}
            }

            if (typeof opts.onStart === 'function') {
                try { opts.onStart(); } catch (_) {}
            }

            const freqBins = new Uint8Array(analyser.frequencyBinCount);
            const timeDomain = new Uint8Array(analyser.fftSize);

            const tickAnalyser = () => {
                if (!isPlayingWav || !activeAnalyser) return;
                if (!isPausedWav) {
                    activeAnalyser.getByteFrequencyData(freqBins);
                    activeAnalyser.getByteTimeDomainData(timeDomain);

                    let sumSq = 0;
                    for (let i = 0; i < timeDomain.length; i++) {
                        const centered = (timeDomain[i] - 128) / 128;
                        sumSq += centered * centered;
                    }
                    const rms = Math.sqrt(sumSq / timeDomain.length);
                    const normalizedEnergy = Math.min(1, rms * 3.6);
                    applyDomVoiceTelemetry(normalizedEnergy, freqBins);
                }
                activeRafId = global.requestAnimationFrame(tickAnalyser);
            };

            return await new Promise((resolve) => {
                const completionPromise = new Promise((doneResolve) => {
                    activePlaybackEndResolver = doneResolve;

                    source.onended = () => {
                        activePlaybackEndResolver = null;
                        stopAudio();
                        if (typeof opts.onEnd === 'function') {
                            try { opts.onEnd(); } catch (_) {}
                        }
                        doneResolve({ played: true, voice: opts.voice || DEFAULT_VOICE });
                    };
                });

                source.start(0);
                activeRafId = global.requestAnimationFrame(tickAnalyser);

                if (opts.resolveOnStart) {
                    resolve({ played: true, voice: opts.voice || DEFAULT_VOICE, completion: completionPromise });
                } else {
                    completionPromise.then(resolve);
                }
            });
        } catch (err) {
            stopAudio();
            return {
                played: false,
                fallbackToOffline: true,
                reason: (err && err.message) ? err.message : 'wav_decode_failed'
            };
        }
    }

    function extractAudioFromPayload(data) {
        if (!data || typeof data !== 'object') return null;
        const directAudio =
            data.audioBase64 ||
            data.audioWavBase64 ||
            data.audioContent ||
            data.audio;
        if (typeof directAudio === 'string' && directAudio.trim()) {
            return {
                data: directAudio,
                mimeType: data.audioMimeType || data.mimeType || 'audio/wav'
            };
        }
        // Check Gemini Multimodal inlineData parts if proxied raw
        const parts =
            data.candidates &&
            data.candidates[0] &&
            data.candidates[0].content &&
            data.candidates[0].content.parts;
        if (Array.isArray(parts)) {
            for (let i = 0; i < parts.length; i++) {
                const inline = parts[i] && parts[i].inlineData;
                if (inline && inline.data && String(inline.mimeType || '').startsWith('audio/')) {
                    return { data: inline.data, mimeType: inline.mimeType };
                }
            }
        }
        return null;
    }

    async function query(params) {
        const opts = params || {};
        const prompt = String(opts.prompt || '').trim();
        if (!prompt) {
            return { ok: false, fallbackToOffline: true, reason: 'empty_prompt' };
        }

        if (global.navigator && global.navigator.onLine === false) {
            return { ok: false, fallbackToOffline: true, reason: 'offline' };
        }

        if (global.location && global.location.protocol === 'file:') {
            return { ok: false, fallbackToOffline: true, reason: 'file_protocol' };
        }

        const authed = isAuthenticated();
        const forceCloud = global.JAI_FORCE_CLOUD_API === true;

        // Clean zero-cost bypass when unauthenticated or running in local preview without credentials
        if (!authed && !forceCloud) {
            return { ok: false, fallbackToOffline: true, reason: 'unauthenticated' };
        }
        if (isLocalStaticHost() && !authed && !forceCloud) {
            return { ok: false, fallbackToOffline: true, reason: 'local_static_preview' };
        }

        const endpoint = opts.endpoint || DEFAULT_ENDPOINT;
        const voice = opts.voice || DEFAULT_VOICE;
        const token = getAuthToken();

        const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json, audio/wav'
        };
        if (token) {
            headers['Authorization'] = `Bearer ${token}`;
        }

        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timeoutId = controller
            ? global.setTimeout(() => controller.abort(), opts.timeoutMs || REQUEST_TIMEOUT_MS)
            : null;

        try {
            const response = await global.fetch(endpoint, {
                method: 'POST',
                headers,
                credentials: 'same-origin',
                body: JSON.stringify({
                    prompt,
                    mode: opts.mode || 'cloud',
                    model: opts.model || DEFAULT_MODEL,
                    voice,
                    voiceConfig: { voiceName: voice },
                    responseAudioMimeType: 'audio/wav',
                    imageBase64: opts.imageBase64 || null
                }),
                signal: controller ? controller.signal : undefined
            });

            if (timeoutId) global.clearTimeout(timeoutId);

            // Fail-safe silent fallback on quota/billing (402/429), auth (401/403), or missing route (404/405/5xx)
            if (!response.ok) {
                let errPayload = null;
                try { errPayload = await response.json(); } catch (_) {}
                return {
                    ok: false,
                    fallbackToOffline: true,
                    status: response.status,
                    text: (errPayload && typeof errPayload.text === 'string') ? errPayload.text : null,
                    reason:
                        response.status === 402 ? 'payment_required_402' :
                        response.status === 429 ? 'rate_limited_429' :
                        (response.status === 401 || response.status === 403) ? 'unauthenticated' :
                        `http_${response.status}`
                };
            }

            const contentType = (response.headers.get('content-type') || '').toLowerCase();

            // Direct binary audio/wav response support
            if (contentType.includes('audio/wav') || contentType.includes('audio/wave') || contentType.includes('audio/x-wav')) {
                const wavArrayBuffer = await response.arrayBuffer();
                const transcriptHeader = response.headers.get('x-jai-transcript') || '';
                let decodedText = '';
                try {
                    decodedText = transcriptHeader ? decodeURIComponent(transcriptHeader) : '';
                } catch (_) {
                    decodedText = transcriptHeader;
                }
                return {
                    ok: true,
                    fallbackToOffline: false,
                    voice,
                    text: decodedText || 'Cloud Kore audio response transmitted.',
                    audioBuffer: wavArrayBuffer,
                    audioMimeType: 'audio/wav'
                };
            }

            const data = await response.json();
            if (!data || data.fallbackToOffline === true) {
                return {
                    ok: false,
                    fallbackToOffline: true,
                    text: (data && typeof data.text === 'string' && data.text.trim()) ? data.text.trim() : null,
                    reason: 'fallback_to_offline_flag'
                };
            }

            const extractedAudio = extractAudioFromPayload(data);
            const responseText = (typeof data.text === 'string' && data.text.trim()) ? data.text.trim() : '';

            if (!responseText && !extractedAudio) {
                return { ok: false, fallbackToOffline: true, reason: 'empty_cloud_payload' };
            }

            return {
                ok: true,
                fallbackToOffline: false,
                voice: data.voice || voice,
                text: responseText || 'Cloud Kore audio response transmitted.',
                audioBase64: extractedAudio ? extractedAudio.data : null,
                audioMimeType: extractedAudio ? extractedAudio.mimeType : null
            };
        } catch (err) {
            if (timeoutId) global.clearTimeout(timeoutId);
            return {
                ok: false,
                fallbackToOffline: true,
                reason: (err && err.name === 'AbortError') ? 'timeout' : 'network_unavailable'
            };
        }
    }

    const JaiCloudBridge = {
        DEFAULT_VOICE,
        DEFAULT_ENDPOINT,
        getAuthToken,
        isAuthenticated,
        isLocalStaticHost,
        get isPlayingAudio() {
            return isPlayingWav;
        },
        get isPlayingCloudAudio() {
            return isPlayingWav;
        },
        get isPausedAudio() {
            return isPausedWav;
        },
        query,
        playWavAudio,
        pauseAudio,
        resumeAudio,
        stopAudio
    };

    global.JaiCloudBridge = JaiCloudBridge;
})(typeof window !== 'undefined' ? window : globalThis);
