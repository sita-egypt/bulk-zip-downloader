# Bulk Zip Downloader

A small local web app that downloads a zip file (default `FTP.zip`) from a list of domains into per-domain folders, with a live progress bar for each download.

Zero dependencies - only Node.js is required.

## Run

Double-click `start.bat`, or:

```
node server.js
```

Then open http://localhost:3939.

## Use

1. Paste domains, one per line. Optional custom folder: `example.com, D:\Other\Folder`. Full URLs also work.
2. Set the target location. Each domain gets its own sub-folder, created if missing.
3. Click **Start downloading**.

Options: file name, parallel downloads (1-8), skip if file exists, reject non-zip responses.
Downloads are written to a `.part` file and moved into place only after validation.

## Security

The server binds to 127.0.0.1 only and rejects requests whose Host or Origin is not localhost.
