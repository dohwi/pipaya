package pipaya.push;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.net.Uri;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import java.io.ByteArrayOutputStream;
import java.io.FileNotFoundException;
import java.io.InputStream;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.GraphicsMode;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
public class ClipboardImageProviderTest {
    private Context app;
    private ClipboardManager clipboard;
    private ClipboardImageProvider provider;
    private byte[] png;

    @Before public void setUp() {
        app = RuntimeEnvironment.getApplication();
        clipboard = app.getSystemService(ClipboardManager.class);
        ProviderInfo info = new ProviderInfo();
        info.name = ClipboardImageProvider.class.getName();
        info.packageName = app.getPackageName();
        info.authority = info.packageName + ".clipboard-images";
        info.grantUriPermissions = true;
        provider = Robolectric.buildContentProvider(ClipboardImageProvider.class).create(info).get();
        Bitmap bitmap = Bitmap.createBitmap(2, 1, Bitmap.Config.ARGB_8888);
        bitmap.setPixel(0, 0, Color.GREEN);
        bitmap.setPixel(1, 0, Color.MAGENTA);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, out));
        png = out.toByteArray();
    }

    private Uri copy() {
        ClipboardImageProvider.Companion.copy(app, png);
        ClipData clip = clipboard.getPrimaryClip();
        assertEquals(1, clip.getItemCount());
        assertEquals(1, clip.getDescription().getMimeTypeCount());
        assertEquals("image/png", clip.getDescription().getMimeType(0));
        assertNull(clip.getItemAt(0).getText());
        return clip.getItemAt(0).getUri();
    }

    @Test public void imageIsDiscoverableAndReadableWithoutLosingColor() throws Exception {
        Uri uri = copy();
        assertEquals("content", uri.getScheme());
        assertEquals(app.getPackageName() + ".clipboard-images", uri.getAuthority());
        assertEquals("image/png", provider.getTypeAnonymous(uri));
        assertEquals("image/png", app.getContentResolver().getType(uri));
        for (String filter : new String[]{"*/*", "image/*", "image/png"}) {
            assertArrayEquals(new String[]{"image/png"}, provider.getStreamTypes(uri, filter));
        }
        assertNull(provider.getStreamTypes(uri, "text/*"));
        try (Cursor c = app.getContentResolver().query(uri, null, null, null, null)) {
            assertTrue(c.moveToFirst());
            assertEquals("image/png", c.getString(c.getColumnIndexOrThrow(MediaStore.MediaColumns.MIME_TYPE)));
            assertEquals(png.length, c.getLong(c.getColumnIndexOrThrow(OpenableColumns.SIZE)));
        }
        try (InputStream in = app.getContentResolver().openTypedAssetFileDescriptor(uri, "image/*", null).createInputStream()) {
            Bitmap bitmap = BitmapFactory.decodeStream(in);
            assertEquals(Color.GREEN, bitmap.getPixel(0, 0));
            assertEquals(Color.MAGENTA, bitmap.getPixel(1, 0));
        }
    }

    @Test public void readOnlyAndLimitedToTheClipboardCache() throws Exception {
        Uri uri = copy();
        assertThrows(FileNotFoundException.class, () -> provider.openFile(uri, "rw"));
        assertThrows(UnsupportedOperationException.class, () -> provider.delete(uri, null, null));
        for (String path : new String[]{"/updates/pipaya-update.apk", "/%2e%2e%2fimage-1.png", "/image-1.png/extra"}) {
            Uri other = uri.buildUpon().encodedPath(path).build();
            assertNull(provider.getTypeAnonymous(other));
            assertThrows(FileNotFoundException.class, () -> provider.openFile(other, "r"));
        }
        assertThrows(IllegalArgumentException.class, () -> ClipboardImageProvider.Companion.copy(app, new byte[]{1, 2}));
        assertEquals(uri, clipboard.getPrimaryClip().getItemAt(0).getUri());
        assertNotEquals(uri, copy());
        try (InputStream in = app.getContentResolver().openInputStream(uri)) {
            assertNotNull(BitmapFactory.decodeStream(in));
        }
    }
}
