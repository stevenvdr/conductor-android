package build.conductor.android.client.ui.settings

import android.content.Context
import android.util.Log
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import build.conductor.android.client.data.mac.MacPairing
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning

/** Pairs the app with the bridge on a Mac, for the local workspaces there. */
@Composable
fun MacSection(viewModel: MacViewModel, pairedMac: MacPairing?, onPaired: () -> Unit) {
    LaunchedEffect(viewModel) { viewModel.pairedEvents.collect { onPaired() } }
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("Your Mac", style = MaterialTheme.typography.titleMedium)
        if (pairedMac == null) PairMac(viewModel) else PairedMac(pairedMac, viewModel::forget)
    }
}

@Composable
private fun PairMac(viewModel: MacViewModel) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val context = LocalContext.current
    var isTyping by remember { mutableStateOf(false) }
    Text("Work in the local workspaces on your Mac. Run \"conductor-bridge pair\" there, then scan the QR code.", style = MaterialTheme.typography.bodyMedium)
    Button(
        enabled = !state.isPairing,
        onClick = {
            startScan(context, onScanned = viewModel::pair, onFailed = { viewModel.onScanFailed("The scanner did not start. Paste the code instead.") })
        },
    ) {
        if (state.isPairing) CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp) else Text("Pair a Mac")
    }
    state.error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
    if (isTyping) {
        OutlinedTextField(
            value = state.codeInput,
            onValueChange = viewModel::onCodeInputChange,
            label = { Text("Text below the QR code") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedButton(onClick = { viewModel.pair(state.codeInput) }, enabled = state.codeInput.isNotBlank() && !state.isPairing) { Text("Pair") }
    } else {
        TextButton(onClick = { isTyping = true }) { Text("Paste the code instead") }
    }
}

/** Google Play services shows the camera, so the app needs no camera permission. */
private fun startScan(context: Context, onScanned: (String) -> Unit, onFailed: () -> Unit) {
    val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).enableAutoZoom().build()
    // The scanner can also fail before it starts, for example on a phone without Play services.
    val scan = runCatching { GmsBarcodeScanning.getClient(context, options).startScan() }
        .onFailure { Log.w("MacSection", "The QR scanner did not start", it) }
        .getOrNull() ?: return onFailed()
    scan.addOnSuccessListener { barcode -> onScanned(barcode.rawValue.orEmpty()) }
        .addOnFailureListener { onFailed() }
}

@Composable
private fun PairedMac(mac: MacPairing, onForget: () -> Unit) {
    var isConfirming by remember { mutableStateOf(false) }
    Text("Paired with ${mac.name}. The app shows its local workspaces.", style = MaterialTheme.typography.bodyMedium)
    OutlinedButton(onClick = { isConfirming = true }) { Text("Forget this Mac") }
    if (isConfirming) {
        AlertDialog(
            onDismissRequest = { isConfirming = false },
            title = { Text("Forget ${mac.name}?") },
            text = { Text("The app goes back to Conductor Cloud. To connect again, scan a new QR code. To also remove this phone from the Mac, run \"conductor-bridge revoke\" there.") },
            confirmButton = { TextButton(onClick = { isConfirming = false; onForget() }) { Text("Forget") } },
            dismissButton = { TextButton(onClick = { isConfirming = false }) { Text("Cancel") } },
        )
    }
}
