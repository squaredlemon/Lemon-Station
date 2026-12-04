const { app, BrowserWindow, session, shell, ipcMain } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');

let mainWindow = null;
const browserPartition = 'persist:lemon-hub-browser';
const trackerBlockStates = new WeakMap();
const trackerHandlersInstalled = new WeakSet();
const downloadHandlersInstalled = new WeakSet();
const browserDownloads = [];
let nextBrowserDownloadId = 1;
const commonTrackerDomains = [
    'doubleclick.net',
    'google-analytics.com',
    'googletagmanager.com',
    'connect.facebook.net',
    'analytics.tiktok.com',
    'hotjar.com',
    'segment.io',
    'fullstory.com'
];

function isMainWindowSender(event) {
    return Boolean(mainWindow && event.sender === mainWindow.webContents);
}

function isTrackerDomain(hostname) {
    return commonTrackerDomains.some((domain) => hostname === domain || hostname.endsWith('.' + domain));
}

function installTrackerBlocking(sessionPartition) {
    if (trackerHandlersInstalled.has(sessionPartition)) return;
    trackerHandlersInstalled.add(sessionPartition);
    trackerBlockStates.set(sessionPartition, false);
    sessionPartition.webRequest.onBeforeRequest((details, callback) => {
        if (!trackerBlockStates.get(sessionPartition)) {
            callback({});
            return;
        }

        function installBrowserDownloads(browserSession) {
            if (downloadHandlersInstalled.has(browserSession)) return;
            downloadHandlersInstalled.add(browserSession);
            browserSession.on('will-download', (_event, item) => {
                const download = {
                    id: nextBrowserDownloadId++,
                    filename: item.getFilename(),
                    state: 'progressing',
                    receivedBytes: 0,
                    totalBytes: item.getTotalBytes(),
                    savePath: ''
                };
                browserDownloads.unshift(download);
                browserDownloads.splice(20);
                const update = () => {
                    download.filename = item.getFilename();
                    download.receivedBytes = item.getReceivedBytes();
                    download.totalBytes = item.getTotalBytes();
                    download.state = item.getState();
                    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('browser:download-updated');
                };
                item.on('updated', update);
                item.once('done', (_doneEvent, state) => {
                    download.state = state;
                    download.savePath = state === 'completed' ? item.getSavePath() : '';
                    update();
                });
                update();
            });
        }
        try {
            const requestHost = new URL(details.url).hostname.toLowerCase();
            const source = details.initiator || details.referrer || '';
            const sourceHost = source ? new URL(source).hostname.toLowerCase() : '';
            callback({ cancel: Boolean(sourceHost && sourceHost !== requestHost && isTrackerDomain(requestHost)) });
        } catch (_error) {
            callback({});
        }
    });
}

function allowWebUrl(url) {
    try {
        return ['http:', 'https:'].includes(new URL(url).protocol);
    } catch (error) {
        return false;
    }
}

function openExternalUrl(url) {
    if (!allowWebUrl(url)) return;
    shell.openExternal(url).catch((error) => {
        console.error('Could not open external link:', error);
    });
}

function validateAIWorkerUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch (error) {
        throw new Error('Enter a valid Lemon AI Worker URL.');
    }
    const localWorker = url.protocol === 'http:' &&
        ['localhost', '127.0.0.1'].includes(url.hostname) &&
        url.port === '8787';
    if ((!localWorker && (url.protocol !== 'https:' || !url.hostname.endsWith('.workers.dev'))) ||
        url.username || url.password || url.search || url.hash ||
        (url.pathname !== '/' && url.pathname !== '')) {
        throw new Error('Use an HTTPS Cloudflare workers.dev URL.');
    }
    return url.origin;
}

ipcMain.handle('lemon-ai:request', async (event, workerUrl, accessCode, action, payload) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
        throw new Error('Lemon AI requests are only available from the app window.');
    }
    const endpoint = validateAIWorkerUrl(workerUrl);
    if (typeof accessCode !== 'string' || accessCode.length < 32 || accessCode.length > 128) {
        throw new Error('Enter the private access code for this Worker.');
    }
    if (!['health', 'chat'].includes(action)) throw new Error('Unsupported Lemon AI request.');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    try {
        const response = await fetch(endpoint + (action === 'health' ? '/health' : '/api/chat'), {
            method: action === 'health' ? 'GET' : 'POST',
            headers: {
                Authorization: 'Bearer ' + accessCode,
                ...(action === 'chat' ? { 'Content-Type': 'application/json' } : {})
            },
            body: action === 'chat' ? JSON.stringify(payload) : undefined,
            signal: controller.signal
        });

        ipcMain.handle('browser:set-tracker-blocking', (event, enabled) => {
            if (!isMainWindowSender(event)) throw new Error('Browser privacy settings are only available from the app window.');
            if (typeof enabled !== 'boolean') throw new Error('Tracker blocking setting must be enabled or disabled.');
            const browserSession = session.fromPartition(browserPartition);
            installTrackerBlocking(browserSession);
            trackerBlockStates.set(browserSession, enabled);
            return { enabled };
        });

        ipcMain.handle('browser:clear-site-data', async (event, origin) => {
            if (!isMainWindowSender(event)) throw new Error('Site data can only be cleared from the app window.');
            let url;
            try {
                url = new URL(origin);
            } catch (_error) {
                throw new Error('Open a valid website before clearing its data.');
            }
            if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin || url.username || url.password) {
                throw new Error('Only cookies and data for a valid website origin can be cleared.');
            }
            await session.fromPartition(browserPartition).clearStorageData({
                origin: url.origin,
                storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage']
            });
            return { cleared: true, origin: url.origin };
        });

        ipcMain.handle('browser:get-downloads', (event) => {
            if (!isMainWindowSender(event)) throw new Error('Downloads are only available from the app window.');
            return browserDownloads.map(({ id, filename, state, receivedBytes, totalBytes }) => ({
                id, filename, state, receivedBytes, totalBytes
            }));
        });

        ipcMain.handle('browser:open-download', async (event, id) => {
            if (!isMainWindowSender(event)) throw new Error('Downloads are only available from the app window.');
            const download = browserDownloads.find((item) => item.id === id);
            if (!download || download.state !== 'completed' || !download.savePath) {
                throw new Error('That download is not ready to open.');
            }
            const error = await shell.openPath(download.savePath);
            if (error) throw new Error(error);
            return { opened: true };
        });
        const data = await response.json();
        return { ok: response.ok, status: response.status, data };
    } finally {
        clearTimeout(timeout);
    }
});

function createWindow() {
    const windowOptions = {
        width: 1366,
        height: 868,
        backgroundColor: '#050506',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            webviewTag: true,
            preload: path.join(__dirname, 'preload.js')
        }
    };

    if (process.platform === 'darwin') {
        Object.assign(windowOptions, {
            titleBarStyle: 'hidden',
            vibrancy: 'under-window',
            visualEffectState: 'active'
        });
    } else {
        windowOptions.icon = path.join(__dirname, 'assets', process.platform === 'win32'
            ? 'lemon-station-icon.ico'
            : 'lemon-station-icon.png');
    }

    mainWindow = new BrowserWindow(windowOptions);
    mainWindow.on('closed', () => { mainWindow = null; });
    mainWindow.webContents.on('dom-ready', () => {
        mainWindow.webContents.executeJavaScript("document.body.classList.add('electron-app')").catch((error) => {
            console.error('Could not apply Electron window layout:', error);
        });
    });
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        openExternalUrl(url);
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (url !== pathToFileURL(path.join(__dirname, 'index.html')).href) event.preventDefault();
    });
    mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
        if (params.src !== 'about:blank' && !allowWebUrl(params.src || '')) {
            event.preventDefault();
            return;
        }
        delete webPreferences.preload;
        webPreferences.nodeIntegration = false;
        webPreferences.contextIsolation = true;
        webPreferences.sandbox = true;
        webPreferences.webSecurity = true;
        webPreferences.allowRunningInsecureContent = false;
        params.allowpopups = false;
        const webviewSession = params.partition
            ? session.fromPartition(params.partition)
            : session.defaultSession;
        if (params.partition === browserPartition) {
            installTrackerBlocking(webviewSession);
            installBrowserDownloads(webviewSession);
        }
        webviewSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    });

    // Directly loads the index.html sitting right next to it in this folder
    mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
