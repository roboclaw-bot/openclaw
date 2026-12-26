package test.example.documents;

import android.content.*;
import android.database.*;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.*;

public class Documents extends ContentProvider {
    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) {
        switch (uri.getLastPathSegment()) {
            case "East.csv": case "West.csv": return "text/comma-separated-values";
            case "Note.txt": return "text/plain";
            case "Large.pdf": case "Agenda.pdf": return "application/pdf";
            default: throw new IllegalArgumentException();
        }
    }
    private File document(Uri uri) {
        getType(uri);
        String name = uri.getLastPathSegment();
        File file = new File(getContext().getFilesDir(), name);
        if (!file.exists()) {
            try (RandomAccessFile out = new RandomAccessFile(file, "rw")) {
                out.writeBytes(name.endsWith(".csv") ? "area,units\n" + name.substring(0,4) + ",5\n" : name);
                if (name.equals("Large.pdf")) out.setLength(9 * 1024 * 1024);
            } catch (IOException e) { throw new IllegalStateException(e); }
        }
        return file;
    }
    @Override public Cursor query(Uri uri, String[] projection, String filter, String[] args, String order) {
        File file = document(uri);
        String[] cols = projection == null ? new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE} : projection;
        MatrixCursor cursor = new MatrixCursor(cols);
        MatrixCursor.RowBuilder row = cursor.newRow();
        for (String col : cols) {
            if (OpenableColumns.DISPLAY_NAME.equals(col)) row.add(file.getName());
            else if (OpenableColumns.SIZE.equals(col)) row.add(file.length());
            else row.add(null);
        }
        return cursor;
    }
    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!mode.equals("r")) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(document(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }
    @Override public Uri insert(Uri uri, ContentValues data) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String filter, String[] args) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues data, String filter, String[] args) { throw new UnsupportedOperationException(); }
}
