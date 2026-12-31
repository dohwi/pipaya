package pipaya.push

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.MatrixCursor
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

/** PNG-only clipboard. A keyboard can identify a picture before Android grants access to its bytes.
 * The generic FileProvider returns application/octet-stream for anonymous type checks and no stream types. */
class ClipboardImageProvider : ContentProvider() {
    override fun onCreate() = true

    // Type probes must not reveal whether a particular copy exists.
    override fun getType(uri: Uri) = if (isImagePath(uri)) PNG else null
    override fun getTypeAnonymous(uri: Uri) = getType(uri)
    override fun getStreamTypes(uri: Uri, filter: String): Array<String>? =
        if (isImagePath(uri) && ClipDescription.compareMimeTypes(PNG, filter)) arrayOf(PNG) else null

    private fun file(uri: Uri): File {
        if (!isImagePath(uri)) throw FileNotFoundException()
        return File(directory(requireNotNull(context)), requireNotNull(uri.lastPathSegment))
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException()
        return ParcelFileDescriptor.open(file(uri), ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
                       selectionArgs: Array<out String>?, sortOrder: String?): MatrixCursor {
        val file = file(uri)
        val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE, MediaStore.MediaColumns.MIME_TYPE)
        return MatrixCursor(columns, 1).apply {
            if (file.isFile) addRow(columns.map {
                when (it) {
                    OpenableColumns.DISPLAY_NAME -> file.name
                    OpenableColumns.SIZE -> file.length()
                    MediaStore.MediaColumns.MIME_TYPE -> PNG
                    else -> null
                }
            })
        }
    }

    override fun insert(uri: Uri, values: ContentValues?) = throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?) = throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, args: Array<out String>?) = throw UnsupportedOperationException()

    companion object {
        private const val PNG = "image/png"
        private val path = Regex("/image-[0-9]+[.]png")
        private fun directory(context: Context) = File(context.cacheDir, "clipboard-images")
        private fun isImagePath(uri: Uri) = uri.encodedPath?.matches(path) == true && uri.query == null && uri.fragment == null

        @Synchronized
        fun copy(context: Context, bytes: ByteArray) {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            require(bounds.outMimeType == PNG && bounds.outWidth > 0 && bounds.outHeight > 0)
            val dir = directory(context).apply { mkdirs() }
            val file = File.createTempFile("image-", ".png", dir)
            try {
                file.writeBytes(bytes)
                val uri = Uri.Builder().scheme("content").authority(context.packageName + ".clipboard-images")
                    .appendPath(file.name).build()
                // Exercise the same typed read a clipboard consumer requests before replacing the clip.
                requireNotNull(context.contentResolver.openTypedAssetFileDescriptor(uri, "image/*", null)).use {
                    check(it.length == bytes.size.toLong())
                }
                val clipboard = requireNotNull(context.getSystemService(ClipboardManager::class.java))
                clipboard.setPrimaryClip(ClipData(file.name, arrayOf(PNG), ClipData.Item(uri)))
            } catch (e: Exception) {
                file.delete()
                throw e
            }
            // Keep recent copies for delayed paste; never evict the current clip on tied timestamps.
            val cutoff = System.currentTimeMillis() - 24 * 60 * 60 * 1000L
            dir.listFiles()?.filter { it != file }?.sortedByDescending { it.lastModified() }?.forEachIndexed { index, old ->
                if (index >= 3 || old.lastModified() < cutoff) old.delete()
            }
        }
    }
}
