package build.conductor.android.client.data.mac

import build.conductor.android.client.data.api.createConductorApi
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test
import java.net.InetAddress

class MacClientTest {
    private val certificate = HeldCertificate.Builder().commonName("conductor-android-bridge").build()
    private val fingerprint = fingerprintOf(certificate.certificate.encoded)
    private val server = MockWebServer()

    @Before
    fun setUp() {
        server.useHttps(HandshakeCertificates.Builder().heldCertificate(certificate).build().sslSocketFactory())
        server.start()
    }

    @After
    fun tearDown() = server.close()

    private fun code(fingerprint: String = this.fingerprint) = PairingCode(1, "Mac", listOf(server.hostName), server.port, fingerprint, "code")

    private fun answer(status: Int, body: String) = server.enqueue(MockResponse.Builder().code(status).body(body).build())

    @Test
    fun `pairing exchanges the code for a token`() = runBlocking {
        answer(200, """{"token":"device-token","name":"Steven's Mac"}""")

        val pairing = HttpMacPairer("Pixel").pair(code())

        assertEquals(MacPairing("Steven's Mac", listOf(server.hostName), server.port, fingerprint, "device-token"), pairing)
        assertEquals("/pair", server.takeRequest().url.encodedPath)
    }

    @Test
    fun `a used code shows the message of the bridge`() {
        answer(403, """{"userMessage":"This QR code is used or expired."}""")

        val exception = assertThrows(PairingException::class.java) { runBlocking { HttpMacPairer("Pixel").pair(code()) } }

        assertEquals("This QR code is used or expired.", exception.message)
    }

    @Test
    fun `a different certificate gets no request`() {
        val exception = assertThrows(PairingException::class.java) { runBlocking { HttpMacPairer("Pixel").pair(code("A".repeat(43))) } }

        assertEquals("Another device answered instead of Mac. Scan a new QR code.", exception.message)
        assertEquals(0, server.requestCount)
    }

    /** GitHub's machines resolve localhost to an IPv6 and an IPv4 address, and the server listens on one of them. */
    @Test
    fun `a different certificate is recognised behind an address that refuses the connection`() {
        val twoAddresses = OkHttpClient.Builder().dns { listOf(InetAddress.getByName("127.0.0.2"), InetAddress.getByName(server.hostName)) }.build()

        val exception = assertThrows(PairingException::class.java) { runBlocking { HttpMacPairer("Pixel", twoAddresses).pair(code("A".repeat(43))) } }

        assertEquals("Another device answered instead of Mac. Scan a new QR code.", exception.message)
    }

    @Test
    fun `with a paired Mac, API calls go to the Mac with its token`() = runBlocking {
        answer(200, """{"userId":"u","name":"Mac"}""")
        val mac = MacPairing("Mac", listOf(server.hostName), server.port, fingerprint, "device-token")

        val me = createConductorApi(apiKey = { mac.token }, mac = { mac }).me()

        assertEquals("Mac", me.name)
        assertEquals("Bearer device-token", server.takeRequest().headers["Authorization"])
    }
}
