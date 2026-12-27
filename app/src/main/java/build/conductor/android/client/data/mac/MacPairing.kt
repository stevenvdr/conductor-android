package build.conductor.android.client.data.mac

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

private val pairingJson = Json { ignoreUnknownKeys = true }

/** The QR code of `conductor-bridge pair`. The short names keep the code small enough for a terminal. */
@Serializable
data class PairingCode(
    @SerialName("v") val version: Int,
    @SerialName("n") val macName: String,
    @SerialName("h") val hosts: List<String>,
    @SerialName("p") val port: Int,
    /** SHA-256 of the certificate of the bridge, in base64url. */
    @SerialName("f") val fingerprint: String,
    /** Exchanged once for a device token. */
    @SerialName("c") val code: String,
) {
    companion object {
        private const val SUPPORTED_VERSION = 1
        private const val MAX_PORT = 65_535
        private const val FINGERPRINT_LENGTH = 43

        /** Null when [text] is not a pairing code that this app can use. */
        fun parse(text: String): PairingCode? = runCatching { pairingJson.decodeFromString(serializer(), text.trim()) }.getOrNull()?.takeIf {
            it.version == SUPPORTED_VERSION && it.hosts.isNotEmpty() && it.port in 1..MAX_PORT && it.fingerprint.length == FINGERPRINT_LENGTH && it.code.isNotEmpty()
        }
    }
}

/** A paired Mac. The app saves it encrypted, because [token] can start agents on that Mac. */
@Serializable
data class MacPairing(
    val name: String,
    val hosts: List<String>,
    val port: Int,
    val fingerprint: String,
    val token: String,
) {
    fun toJson(): String = pairingJson.encodeToString(serializer(), this)

    companion object {
        fun fromJson(text: String): MacPairing? = runCatching { pairingJson.decodeFromString(serializer(), text) }.getOrNull()
    }
}
