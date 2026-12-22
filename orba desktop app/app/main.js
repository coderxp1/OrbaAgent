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
  installBackend();
  setTimeout(createWindow, 500);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
