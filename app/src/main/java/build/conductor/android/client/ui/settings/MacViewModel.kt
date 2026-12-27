package build.conductor.android.client.ui.settings

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import build.conductor.android.client.ApiKeyState
import build.conductor.android.client.data.mac.MacPairer
import build.conductor.android.client.data.mac.PairingCode
import build.conductor.android.client.data.mac.PairingException
import build.conductor.android.client.data.settings.SecretStore
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class MacUiState(val codeInput: String = "", val isPairing: Boolean = false, val error: String? = null)

class MacViewModel(
    private val pairer: MacPairer,
    private val store: SecretStore,
    private val connection: StateFlow<ApiKeyState>,
) : ViewModel() {
    private val state = MutableStateFlow(MacUiState())
    val uiState: StateFlow<MacUiState> = state.asStateFlow()

    private val paired = Channel<Unit>(Channel.BUFFERED)
    val pairedEvents: Flow<Unit> = paired.receiveAsFlow()

    fun onCodeInputChange(value: String) = state.update { it.copy(codeInput = value, error = null) }

    fun onScanFailed(message: String) = state.update { it.copy(error = message) }

    fun pair(text: String) {
        if (state.value.isPairing) return
        val code = PairingCode.parse(text)
        if (code == null) {
            state.update { it.copy(error = "This is not a pairing code of conductor-bridge.") }
            return
        }
        state.update { it.copy(isPairing = true, error = null) }
        viewModelScope.launch {
            try {
                val pairing = pairer.pair(code)
                store.save(pairing.toJson())
                // The home screen loads at once, so the requests must go to the Mac by then.
                connection.first { (it as? ApiKeyState.Present)?.mac == pairing }
                state.value = MacUiState()
                paired.send(Unit)
            } catch (exception: PairingException) {
                state.update { it.copy(isPairing = false, error = exception.message) }
            }
        }
    }

    fun forget() {
        viewModelScope.launch { store.clear() }
    }
}
