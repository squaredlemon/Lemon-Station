const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lemonAI', Object.freeze({
    request: function(workerUrl, accessCode, action, payload) {
        return ipcRenderer.invoke('lemon-ai:request', workerUrl, accessCode, action, payload);
    }
}));

contextBridge.exposeInMainWorld('lemonBrowser', Object.freeze({
    setTrackerBlocking: function(enabled) {
        return ipcRenderer.invoke('browser:set-tracker-blocking', enabled);
    },
    clearSiteData: function(origin) {
        return ipcRenderer.invoke('browser:clear-site-data', origin);
    },
    getDownloads: function() {
        return ipcRenderer.invoke('browser:get-downloads');
    },
    openDownload: function(id) {
        return ipcRenderer.invoke('browser:open-download', id);
    }
}));
