package dev.openrtc.avatar.localaudio

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Base64
import androidx.core.app.ActivityCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineMoonshineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

@InvokeArg
class CaptureArgs {
    var maxSeconds: Int = 30
}

@InvokeArg
class TranscriptionArgs {
    var modelDirectory: String = ""
}

@TauriPlugin
class LocalAudioPlugin(private val activity: Activity) : Plugin(activity) {
    private val sampleRate = 16_000
    private val recording = AtomicBoolean(false)
    private var recorder: AudioRecord? = null
    private var worker: Thread? = null
    private var captured = ByteArrayOutputStream()

    @Command
    fun startCapture(invoke: Invoke) {
        if (ActivityCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(
                activity,
                arrayOf(Manifest.permission.RECORD_AUDIO),
                7_401,
            )
            invoke.reject("Microphone permission requested. Approve it, then press and hold again.")
            return
        }
        if (recording.get()) {
            invoke.reject("Microphone capture is already active.")
            return
        }
        val args = invoke.parseArgs(CaptureArgs::class.java)
        val maxSeconds = args.maxSeconds.coerceIn(1, 30)
        val minimum = AudioRecord.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minimum <= 0) {
            invoke.reject("This device cannot initialize microphone capture.")
            return
        }
        val audioRecord = AudioRecord(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            minimum * 2,
        )
        if (audioRecord.state != AudioRecord.STATE_INITIALIZED) {
            audioRecord.release()
            invoke.reject("This device could not initialize its microphone.")
            return
        }
        captured = ByteArrayOutputStream()
        recorder = audioRecord
        recording.set(true)
        audioRecord.startRecording()
        worker = Thread {
            val buffer = ByteArray(minimum)
            val byteLimit = sampleRate * 2 * maxSeconds
            while (recording.get() && captured.size() < byteLimit) {
                val remaining = byteLimit - captured.size()
                val count = audioRecord.read(buffer, 0, minOf(buffer.size, remaining))
                if (count > 0) {
                    synchronized(captured) {
                        captured.write(buffer, 0, count)
                    }
                }
            }
            recording.set(false)
        }.also {
            it.name = "assistant-local-audio"
            it.start()
        }
        invoke.resolve(JSObject().put("recording", true))
    }

    @Command
    fun stopCapture(invoke: Invoke) {
        val capture = finishCapture()
        if (capture == null) {
            invoke.reject("Microphone capture is not active.")
            return
        }
        val bytes = capture
        invoke.resolve(
            JSObject()
                .put("sampleRate", sampleRate)
                .put("sampleCount", bytes.size / 2)
                .put("pcm16Base64", Base64.encodeToString(bytes, Base64.NO_WRAP)),
        )
    }

    @Command
    fun stopAndTranscribe(invoke: Invoke) {
        val args = invoke.parseArgs(TranscriptionArgs::class.java)
        val bytes = finishCapture()
        if (bytes == null) {
            invoke.reject("Microphone capture is not active.")
            return
        }
        val sampleCount = bytes.size / 2
        Thread {
            runCatching {
                transcribe(args.modelDirectory, bytes)
            }.onSuccess { text ->
                invoke.resolve(
                    JSObject()
                        .put("text", text)
                        .put("sampleRate", sampleRate)
                        .put("sampleCount", sampleCount),
                )
            }.onFailure { error ->
                invoke.reject(error.message ?: "Local speech transcription failed.")
            }
        }.also {
            it.name = "assistant-local-transcription"
            it.start()
        }
    }

    @Command
    fun partialAndTranscribe(invoke: Invoke) {
        val args = invoke.parseArgs(TranscriptionArgs::class.java)
        if (!recording.get()) {
            invoke.reject("Microphone capture is not active.")
            return
        }
        val bytes = synchronized(captured) { captured.toByteArray() }
        val sampleCount = bytes.size / 2
        if (sampleCount < (sampleRate * 0.18).toInt()) {
            invoke.resolve(
                JSObject()
                    .put("text", "")
                    .put("sampleRate", sampleRate)
                    .put("sampleCount", sampleCount),
            )
            return
        }
        Thread {
            runCatching {
                transcribe(args.modelDirectory, bytes, allowEmpty = true)
            }.onSuccess { text ->
                invoke.resolve(
                    JSObject()
                        .put("text", text)
                        .put("sampleRate", sampleRate)
                        .put("sampleCount", sampleCount),
                )
            }.onFailure { error ->
                invoke.reject(error.message ?: "Local speech transcription failed.")
            }
        }.also {
            it.name = "assistant-local-partial-transcription"
            it.start()
        }
    }

    @Command
    fun cancelCapture(invoke: Invoke) {
        recording.set(false)
        recorder?.let {
            runCatching { it.stop() }
            it.release()
        }
        worker?.join(2_000)
        recorder = null
        worker = null
        captured.reset()
        invoke.resolve(JSObject().put("recording", false))
    }

    private fun finishCapture(): ByteArray? {
        val audioRecord = recorder ?: return null
        recording.set(false)
        runCatching { audioRecord.stop() }
        worker?.join(2_000)
        audioRecord.release()
        recorder = null
        worker = null
        val bytes = synchronized(captured) { captured.toByteArray() }
        captured.reset()
        return bytes
    }

    private fun transcribe(
        modelDirectory: String,
        bytes: ByteArray,
        allowEmpty: Boolean = false,
    ): String {
        if (bytes.size < (sampleRate * 2 * 0.18).toInt()) {
            if (allowEmpty) return ""
            throw IllegalStateException("No speech was detected.")
        }
        if (bytes.size % 2 != 0) {
            throw IllegalStateException("Native microphone capture returned malformed PCM audio.")
        }
        val directory = File(modelDirectory).canonicalFile
        val required = listOf(
            "preprocess.onnx",
            "encode.int8.onnx",
            "uncached_decode.int8.onnx",
            "cached_decode.int8.onnx",
            "tokens.txt",
        )
        if (!required.all { File(directory, it).isFile }) {
            throw IllegalStateException("The verified Moonshine model is incomplete.")
        }
        val samples = FloatArray(bytes.size / 2)
        for (index in samples.indices) {
            val low = bytes[index * 2].toInt() and 0xff
            val high = bytes[index * 2 + 1].toInt()
            val pcm = (high shl 8) or low
            samples[index] = pcm.toShort().toFloat() / 32768.0f
        }
        val moonshine = OfflineMoonshineModelConfig(
            preprocessor = File(directory, "preprocess.onnx").path,
            encoder = File(directory, "encode.int8.onnx").path,
            uncachedDecoder = File(directory, "uncached_decode.int8.onnx").path,
            cachedDecoder = File(directory, "cached_decode.int8.onnx").path,
        )
        val config = OfflineRecognizerConfig(
            modelConfig = OfflineModelConfig(
                moonshine = moonshine,
                tokens = File(directory, "tokens.txt").path,
                numThreads = 2,
            ),
        )
        val recognizer = OfflineRecognizer(config = config)
        val stream = recognizer.createStream()
        return try {
            stream.acceptWaveform(samples, sampleRate)
            recognizer.decode(stream)
            val text = recognizer.getResult(stream).text.trim()
            if (text.isEmpty() && !allowEmpty) {
                throw IllegalStateException("No speech was detected.")
            }
            text
        } finally {
            stream.release()
            recognizer.release()
        }
    }
}
