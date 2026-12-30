package pipaya.push

import android.graphics.BitmapFactory
import android.text.InputType
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import androidx.core.view.inputmethod.EditorInfoCompat
import androidx.core.view.inputmethod.InputConnectionCompat
import androidx.core.view.inputmethod.InputContentInfoCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayOutputStream
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Samsung Keyboard greys out clipboard pictures unless the editor advertises image MIME types. */
class KeyboardImages(private val web: WebView) {
    private class Target(val id: String, val reply: JavaScriptReplyProxy)
    @Volatile private var target: Target? = null
    private var advertised = false

    init {
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)) {
            WebViewCompat.addWebMessageListener(web, "pipayaKeyboard", setOf("http://tauri.localhost")) {
                _, message, _, mainFrame, reply ->
                if (mainFrame && message.type == androidx.webkit.WebMessageCompat.TYPE_STRING) {
                    val id = message.data ?: ""
                    target = if (id.matches(Regex("[a-z0-9]{1,32}"))) Target(id, reply) else null
                    // The DOM focus notification can arrive just after Chromium opened the keyboard.
                    if (target != null && !advertised && web.hasFocus()) {
                        web.context.getSystemService(InputMethodManager::class.java)?.restartInput(web)
                    }
                }
            }
        }
    }

    @Suppress("DEPRECATION") // The View overload hands the content back to WebView instead of the composer.
    fun wrap(base: InputConnection, info: EditorInfo): InputConnection {
        advertised = target != null && info.inputType and InputType.TYPE_TEXT_FLAG_MULTI_LINE != 0
        if (!advertised) return base
        EditorInfoCompat.setContentMimeTypes(info, (EditorInfoCompat.getContentMimeTypes(info) + TYPES).distinct().toTypedArray())
        return InputConnectionCompat.createWrapper(base, info) { content, flags, _ ->
            // Chromium may call commitContent on its IME thread. Only the captured draft may receive the result.
            val owner = target ?: return@createWrapper false
            if (!content.description.hasMimeType("image/*") || content.contentUri.scheme != "content") return@createWrapper false
            try {
                worker.execute {
                    if (target !== owner) return@execute
                    val image = runCatching { readImage(content, flags, owner.id) }.getOrNull()
                    web.post {
                        if (target === owner && web.isAttachedToWindow && web.hasWindowFocus()) {
                            if (image == null) owner.reply.postMessage(owner.id) else owner.reply.postMessage(image)
                        }
                    }
                }
            } catch (_: RejectedExecutionException) {
                web.post { if (target === owner) owner.reply.postMessage(owner.id) }
            }
            true
        }
    }

    private fun readImage(content: InputContentInfoCompat, flags: Int, id: String): ByteArray {
        val uri = content.contentUri
        val context = web.context
        // Our FileProvider also serves updates. Only accept our own clipboard copies from it.
        if (uri.authority?.substringAfterLast('@') == context.packageName + ".fileprovider") {
            require(uri.encodedPath?.matches(Regex("/my_cache_images/clipboard-images/image-[0-9]+[.]png")) == true)
        }
        val grant = flags and InputConnectionCompat.INPUT_CONTENT_GRANT_READ_URI_PERMISSION != 0
        if (grant) content.requestPermission()
        try {
            // Binary frame: focus id, newline, then the original file. No URI or executable script crosses the bridge.
            val output = ByteArrayOutputStream()
            output.write((id + "\n").toByteArray())
            val start = output.size()
            requireNotNull(context.contentResolver.openInputStream(uri)).use { input ->
                val buffer = ByteArray(32768)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    require(n > 0 && output.size() - start + n <= 16 * 1024 * 1024)
                    output.write(buffer, 0, n)
                }
            }
            val bytes = output.toByteArray()
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, start, bytes.size - start, bounds)
            require(bounds.outMimeType in TYPES && bounds.outWidth > 0 && bounds.outHeight > 0)
            require(bounds.outWidth.toLong() * bounds.outHeight <= 50_000_000)
            return bytes
        } finally {
            if (grant) content.releasePermission()
        }
    }

    private companion object {
        val TYPES = arrayOf("image/png", "image/jpeg", "image/webp", "image/gif")
        val worker = ThreadPoolExecutor(0, 1, 30, TimeUnit.SECONDS, ArrayBlockingQueue(4))
    }
}
