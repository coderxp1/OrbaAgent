const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs");

const { installBackend } = require("./backend");
app.disableHardwareAcceleration();

function createWindow() {
  const isScreenshot = process.argv.includes("--screenshot");
  const shotIndex = process.argv.indexOf("--screenshot");
  const shotFile =
    isScreenshot && shotIndex + 1 < process.argv.length ? process.argv[shotIndex + 1] : null;

  const windowOptions = {
    width: isScreenshot ? 1254 : 1200,
    height: isScreenshot ? 1254 : 800,
    useContentSize: isScreenshot,
    enableLargerThanScreen: true,
    show: false,
    skipTaskbar: isScreenshot,
    focusable: !isScreenshot,
    transparent: isScreenshot,
    frame: !isScreenshot,
    backgroundColor: isScreenshot ? "#00000000" : "#09090b",
    webPreferences: {
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      backgroundThrottling: false,
    },
  };

  if (isScreenshot && process.platform === "win32") {
    windowOptions.type = "desktop";
  }

  const mainWindow = new BrowserWindow(windowOptions);

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  mainWindow.once("ready-to-show", () => {
    if (isScreenshot) {
      mainWindow.setContentSize(1254, 1254);
      mainWindow.showInactive();
    } else {
      mainWindow.show();
    }
  });

  if (isScreenshot && shotFile) {
    setTimeout(async () => {
      try {
        const image = await mainWindow.webContents.capturePage();
        const dir = path.dirname(shotFile);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(shotFile, image.toPNG());
      } catch (e) {
        console.error(e);
      } finally {
        app.quit();
      }
    }, 2000);
  }

  if (isScreenshot) {
    mainWindow.loadFile("mascot.html");
  } else {
    mainWindow.loadFile("index.html");
  }
}

app.whenReady().then(() => {
  // The private QA distribution must never silently open production.
  const ownerOnly = app.isPackaged && fs.existsSync(path.join(process.resourcesPath,"orba-owner-only"));
  if (ownerOnly && process.env.ORBA_OWNER_PIPE !== "1") {
    require("electron").dialog.showMessageBoxSync({
      type:"info", title:"OrbaAgent", message:"Launch your private workspace",
      detail:"Open Start-desktop.cmd in the extracted OrbaAgent folder to connect through your private session.",
    });
    return app.quit();
  }
  if (process.env.ORBA_OWNER_PIPE === "1") {
    const url = "http://127.0.0.1:41731";
    if (process.env.ORBA_DESKTOP_BACKEND !== url || !/^[0-9a-f]{64}$/.test(process.env.ORBA_PIPE_ID || "")) return app.quit();
    const partition = "persist:orba-" + require("node:crypto").createHash("sha256").update(url).digest("hex");
    const { cookies } = require("electron").session.fromPartition(partition);
    // Private owner session only. The launcher obtains the leaf over pinned SSH.
    const expected = process.env.ORBA_OWNER_PREVIEW_SHA256;
    if (expected) {
      const session = require("electron").session.fromPartition(partition);
      app.on("certificate-error", (event, contents, target, error, certificate, callback) => {
        if (contents?.session !== session || error !== "net::ERR_CERT_AUTHORITY_INVALID" ||
            !target.startsWith("https://127.0.0.2:41732/api/project-preview/")) return;
        event.preventDefault();
        try {
          const leaf = new (require("node:crypto").X509Certificate)(certificate.data);
          return callback(leaf.fingerprint256 === expected && !!leaf.checkIP("127.0.0.2") &&
            Date.parse(leaf.validFrom) <= Date.now() && Date.now() < Date.parse(leaf.validTo));
        } catch { callback(false); }
      });
    }
    let initial = true;
    const socket = require("node:net").connect("\\\\.\\pipe\\orba-" + process.env.ORBA_PIPE_ID);
    socket.on("error", () => app.quit());
    socket.once("connect", () => socket.write(process.env.ORBA_PIPE_PROOF + "\n"));
    const input = require("node:readline").createInterface({ input: socket });
    input.once("close", () => app.quit());
    input.on("line", async value => {
      if (!/^v1\.[\w-]{1,512}\.[\w-]{43}$/.test(value)) return app.quit();
      try {
        await cookies.set({url, name:"orba_session", value, httpOnly:true, sameSite:"lax"});
        if (initial) {
          initial = false;
          const res = await require("electron").session.fromPartition(partition).fetch(url + "/api/chat/conversations", {redirect:"error", credentials:"include"});
          if (!res.ok) return app.quit();
          installBackend();
          await require("./workspace").openWorkspace(url, partition);
          socket.write("owner-ready\n");
        }
      } catch { app.quit(); }
    });
    return;
  }
  installBackend();
  setTimeout(createWindow, 500);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
