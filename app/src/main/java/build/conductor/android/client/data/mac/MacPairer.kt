package build.conductor.android.client.data.mac

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import javax.net.ssl.SSLException

/** Exchanges the code in a QR code for a device token. */
fun interface MacPairer {
    /** Throws [PairingException] with a message for the user. */
    suspend fun pair(code: PairingCode): MacPairing
}

class PairingException(message: String, cause: Throwable? = null) : Exception(message, cause)

class HttpMacPairer(
    private val deviceName: String,
    private val baseClient: OkHttpClient = OkHttpClient(),
) : MacPairer {
    private val json = Json { ignoreUnknownKeys = true }

    override suspend fun pair(code: PairingCode): MacPairing = withContext(Dispatchers.IO) {
        val body = json.encodeToString(PairRequest.serializer(), PairRequest(code.code, deviceName)).toRequestBody("application/json".toMediaType())
        val request = Request.Builder().url("https://mac.invalid/pair").post(body).build()
        try {
            baseClient.forMac(code.hosts, code.port, code.fingerprint).newCall(request).execute().use { response ->
                val text = response.body.string()
                if (!response.isSuccessful) throw PairingException(json.decodeFromString(PairError.serializer(), text).userMessage)
                val answer = json.decodeFromString(PairResponse.serializer(), text)
                MacPairing(answer.name, code.hosts, code.port, code.fingerprint, answer.token)
            }
        } catch (exception: IOException) {
            // A name can have several addresses. OkHttp throws the failure of the first one, and adds the others as suppressed.
            val isOtherDevice = exception is SSLException || exception.suppressed.any { it is SSLException }
            if (isOtherDevice) throw PairingException("Another device answered instead of ${code.macName}. Scan a new QR code.", exception)
            throw PairingException("The app cannot reach ${code.macName}. Use the same Wi-Fi, or turn on Tailscale on both devices.", exception)
        } catch (exception: IllegalArgumentException) {
            throw PairingException("${code.macName} sent an answer that the app cannot read.", exception)
        }
    }

    @Serializable
    private data class PairRequest(val code: String, val deviceName: String)

    @Serializable
    private data class PairResponse(val token: String, val name: String)

    @Serializable
    private data class PairError(val userMessage: String)
}
