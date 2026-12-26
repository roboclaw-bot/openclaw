package test.example.documents;

import android.app.Activity;
import android.content.*;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import java.io.*;
import java.util.ArrayList;

public class Send extends Activity {
    private void save(String name, String mime, String content) throws IOException {
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        ContentResolver resolver = getContentResolver();
        Uri file = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        try (OutputStream out = resolver.openOutputStream(file)) { out.write(content.getBytes()); }
        values.clear();
        values.put(MediaStore.MediaColumns.IS_PENDING, 0);
        resolver.update(file, values, null, null);
    }
    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        String mode = getIntent().getStringExtra("mode");
        if ("seed".equals(mode)) {
            try {
                save("Agenda.pdf", "application/pdf", "%PDF-1.4\n%%EOF\n");
                save("Budget.csv", "text/csv", "units,cost\n2,8\n");
                save("Sample.json", "application/json", "{}");
            } catch (IOException ex) { throw new IllegalStateException(ex); }
            finish();
            return;
        }
        boolean csv = "csv".equals(mode);
        boolean agenda = "agenda".equals(mode);
        String[] names = csv ? new String[]{"East.csv", "West.csv"} : agenda ? new String[]{"Agenda.pdf"} : new String[]{"Note.txt", "Large.pdf"};
        String type = csv ? "text/comma-separated-values" : agenda ? "application/pdf" : "*/*";
        Intent share = new Intent(Intent.ACTION_SEND_MULTIPLE).setType(type);
        ArrayList<Uri> streams = new ArrayList<>();
        for (String name : names) streams.add(Uri.parse("content://test.example.documents/" + name));
        ClipData clip = new ClipData("Documents", new String[]{type}, new ClipData.Item(streams.get(0)));
        for (int i = 1; i < streams.size(); ++i) clip.addItem(new ClipData.Item(streams.get(i)));
        share.setClipData(clip);
        share.putParcelableArrayListExtra(Intent.EXTRA_STREAM, streams);
        share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (csv) startActivity(Intent.createChooser(share, "Share reports"));
        else startActivity(share.setPackage("ai.openclaw.app.debug"));
        finish();
    }
}
