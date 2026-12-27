package build.conductor.android.client.data.mac

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PairingCodeTest {
    private val fingerprint = "A".repeat(43)
    private val text = """{"v":1,"n":"Steven's Mac","h":["192.168.1.20","100.101.1.2"],"p":7421,"f":"$fingerprint","c":"secret"}"""

    @Test
    fun `the text of the bridge parses`() {
        assertEquals(PairingCode(1, "Steven's Mac", listOf("192.168.1.20", "100.101.1.2"), 7421, fingerprint, "secret"), PairingCode.parse(" $text\n"))
    }

    @Test
    fun `other QR codes and unusable codes are rejected`() {
        val unusable = listOf(
            "https://example.com",
            "{}",
            text.replace("\"v\":1", "\"v\":2"),
            text.replace("7421", "0"),
            text.replace(fingerprint, "short"),
            text.replace("\"192.168.1.20\",\"100.101.1.2\"", ""),
        )
        unusable.forEach { assertNull(it, PairingCode.parse(it)) }
    }

    @Test
    fun `a pairing survives the round trip through the store`() {
        val pairing = MacPairing("Mac", listOf("192.168.1.20"), 7421, fingerprint, "token")

        assertEquals(pairing, MacPairing.fromJson(pairing.toJson()))
        assertNull(MacPairing.fromJson("not json"))
    }
}
