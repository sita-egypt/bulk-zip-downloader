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

By default the server binds to 127.0.0.1 only and rejects requests whose Host or Origin is not localhost.

## Run it on a phone or a server

The app can run on an always-on device (a Linux box, a Raspberry Pi, or an Android phone running [Homedroid](https://github.com/sudiptacmd/homedroid)) and be opened from any computer on your network. Downloads then stay on that device, and the page lists them so you can download each file to the computer you are using.

Set these environment variables (`PORT` is also read, as before):

| Variable | Meaning |
|---|---|
| `BZD_HOST` | `0.0.0.0` to open the app to the network. Default `127.0.0.1` (this machine only). |
| `BZD_DIR` | The folder downloads go into, as `<BZD_DIR>/<domain>/<file>`. **Required** with `BZD_HOST`. |
| `BZD_ALLOW` | Networks allowed to open the page, comma separated, for example `192.168.1.0/24`. Default: all private ranges (10/8, 172.16/12, 192.168/16). |

Example (Homedroid deployment: Node.js runtime, start command `node server.js`):

```
BZD_HOST=0.0.0.0
BZD_DIR=/root/bulk-zip-downloads
BZD_ALLOW=192.168.1.0/24
```

What changes in this mode, on purpose:
- **One download folder.** The target field and the "custom folder after a comma" option are turned off, so nobody who can open the page can write anywhere else.
- **No fetching from the local network.** Addresses on this machine or a private network (127.x, 10.x, 172.16-31.x, 192.168.x, 169.254.x, IPv6 local) are refused, including after redirects and DNS lookups, so the page cannot be used to probe your network.
- **Only plain IP or `localhost` addresses.** A made-up host name is refused, which blocks DNS-rebinding attacks. Open the page by the device's IP address, for example `http://192.168.1.50:3939`.
- **The page has no login.** Anyone in `BZD_ALLOW` can start downloads and fetch the finished files. Keep guests out of `BZD_ALLOW` and do not expose the port to the internet.
- **Disk space.** Downloads are not size-limited. Delete files you no longer need from the device (the page does not delete anything).
