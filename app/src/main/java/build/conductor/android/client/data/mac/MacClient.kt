package build.conductor.android.client.data.mac

import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/** Accepts one certificate only: the one whose fingerprint was in the QR code. */
internal class PinnedTrustManager(private val fingerprint: String) : X509TrustManager {
    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        val certificate = chain?.firstOrNull() ?: throw CertificateException("The Mac sent no certificate.")
        if (fingerprintOf(certificate.encoded) != fingerprint) throw CertificateException("This is not the Mac that you paired.")
    }

    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?): Unit =
        throw CertificateException("The app accepts no client certificates.")

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

internal fun fingerprintOf(encodedCertificate: ByteArray): String =
    Base64.getUrlEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256").digest(encodedCertificate))

/** No address of the paired Mac answers. */
class MacUnreachableException : IOException("Your Mac does not answer. It can be asleep, or on a different network. Tailscale works from everywhere.")

/** Sends each request to the first address of the Mac that answers: home Wi-Fi first, then Tailscale. */
internal class MacHostInterceptor(
    private val hosts: List<String>,
    private val port: Int,
    private val findHost: (List<String>, Int) -> String? = ::firstReachableHost,
) : Interceptor {
    @Volatile
    private var currentHost: String? = null

    override fun intercept(chain: Interceptor.Chain): Response {
        val host = currentHost ?: findHost(hosts, port)?.also { currentHost = it } ?: throw MacUnreachableException()
        val request = chain.request()
        val url = request.url.newBuilder().scheme("https").host(host).port(port).build()
        return try {
            chain.proceed(request.newBuilder().url(url).build())
        } catch (exception: IOException) {
            // The phone can have changed networks. A call that the app cancelled says nothing about the address.
            if (!chain.call().isCanceled()) currentHost = null
            throw exception
        }
    }
}

private fun firstReachableHost(hosts: List<String>, port: Int): String? = hosts.firstOrNull { host ->
    runCatching { Socket().use { it.connect(InetSocketAddress(host, port), PROBE_TIMEOUT_MILLIS) } }.isSuccess
}

/** A client that talks only to the Mac with this certificate. It shares the interceptors of the client that it comes from. */
internal fun OkHttpClient.forMac(hosts: List<String>, port: Int, fingerprint: String): OkHttpClient {
    val trustManager = PinnedTrustManager(fingerprint)
    val sslContext = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trustManager), null) }
    return newBuilder()
        .sslSocketFactory(sslContext.socketFactory, trustManager)
        // The fingerprint identifies the Mac. Its address changes, so the certificate names none.
        .hostnameVerifier { _, _ -> true }
        .connectTimeout(CONNECT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        .followRedirects(false)
        .addInterceptor(MacHostInterceptor(hosts, port))
        .build()
}

/** Keeps the client of the paired Mac, so its connections stay open between requests. */
internal class MacClients(private val cloudClient: OkHttpClient) {
    private var pairing: MacPairing? = null
    private var client: OkHttpClient? = null

    @Synchronized
    fun clientFor(mac: MacPairing): OkHttpClient = client?.takeIf { pairing == mac }
        ?: cloudClient.forMac(mac.hosts, mac.port, mac.fingerprint).also {
            pairing = mac
            client = it
        }
}

private const val PROBE_TIMEOUT_MILLIS = 1_500
private const val CONNECT_TIMEOUT_SECONDS = 5L
