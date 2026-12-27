const { Plugin, Notice, Scope, TFolder, TFile, Component, MarkdownRenderer, normalizePath } = require('obsidian');

class LRUCache {
    constructor(maxSize = 100) {
        this.maxSize = maxSize;
        this.cache = new Map();
    }

    get(key) {
        if (!this.cache.has(key)) return undefined;
        const value = this.cache.get(key);
        this.cache.delete(key);
        this.cache.set(key, value);
        return value;
    }

    set(key, value) {
        if (this.cache.has(key)) {
            this.cache.delete(key);
        } else if (this.cache.size >= this.maxSize) {
            const firstKey = this.cache.keys().next().value;
            this.cache.delete(firstKey);
        }
        this.cache.set(key, value);
    }

    clear() {
        this.cache.clear();
    }
}

class MediaGalleryPlugin extends Plugin {
    constructor(app, manifest) {
        super(app, manifest);
        this.thumbnailCache = new LRUCache(200);
        this.intersectionObserver = null;
        this.pendingRequests = new Map();
        this.workerPool = [];
        this.maxWorkers = 4;
        this.activeGalleries = new Set();
        this.vaultRefreshTimer = null;
        this.pendingVaultChanges = [];
    }

    async onload() {
        this.initWorkerPool();

        this.processor = this.registerMarkdownCodeBlockProcessor('memories', async (source, el, ctx) => {
            try {
                const config = this.parseConfig(source);
                await this.createGallery(el, config, ctx);
            } catch (error) {
                console.error('Media Gallery Error:', error);
                el.createEl('div', {
                    text: 'Error loading gallery',
                    cls: 'memories-gallery-error'
                });
            }
        });

        this.initIntersectionObserver();

        this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
            this.queueVaultRefresh(oldPath, file.path);
        }));
        this.registerEvent(this.app.vault.on('delete', (file) => {
            this.queueVaultRefresh(file.path, null);
        }));
        this.registerEvent(this.app.vault.on('create', (file) => {
            this.queueVaultRefresh(null, file.path);
        }));
    }

    parseConfig(source) {
        const lines = source.trim().split('\n');
        const config = {
            paths: [],
            sortOrder: 'date-desc',
            enableLazyLoad: true,
            gridSize: 200,
            displayType: 'full',
            limit: 50,
            batchSize: 10,
            preloadCount: 3,
            externalUrls: []
        };

        const cleanPath = (p) => {
            let np = normalizePath((p || '').trim());
            if (np === '.') np = './';
            return np;
        };

        for (let line of lines) {
            line = line.trim();
            if (line.startsWith('paths:')) {
                const pathsStr = line.substring(6).trim();
                config.paths = pathsStr
                    .split(',')
                    .map(cleanPath)
                    .filter(Boolean);
            } else if (line.startsWith('sort:')) {
                config.sortOrder = line.substring(5).trim();
            } else if (line.startsWith('lazy:')) {
                config.enableLazyLoad = line.substring(5).trim() === 'true';
            } else if (line.startsWith('size:')) {
                config.gridSize = parseInt(line.substring(5).trim()) || 200;
            } else if (line.startsWith('type:')) {
                config.displayType = line.substring(5).trim();
            } else if (line.startsWith('limit:')) {
                config.limit = parseInt(line.substring(6).trim()) || 50;
            } else if (line.startsWith('batch:')) {
                config.batchSize = parseInt(line.substring(6).trim()) || 10;
            } else if (line.startsWith('youtube:') || line.startsWith('urls:') || line.startsWith('links:')) {
                const value = line.substring(line.indexOf(':') + 1).trim();
                config.externalUrls.push(...value
                    .split(/[,\s]+/)
                    .map(url => url.trim())
                    .filter(url => /^https?:\/\//i.test(url)));
            } else if (/^https?:\/\//i.test(line)) {
                config.externalUrls.push(line);
            } else if (line && !line.includes(':')) {
                config.paths = [cleanPath(line)];
            }
        }

        if (config.paths.length === 0) {
            config.paths = ['./'];
        }

        if (config.displayType === 'compact' && !lines.some(line => line.trim().startsWith('limit:'))) {
            config.limit = 9;
        }

        return config;
    }

    initWorkerPool() {
        for (let i = 0; i < this.maxWorkers; i++) {
            const worker = this.createThumbnailWorker();
            if (worker) {
                this.workerPool.push({
                    worker,
                    busy: false
                });
            }
        }
    }

    createThumbnailWorker() {
        if (typeof Worker === 'undefined') return null;

        const workerCode = `
            self.addEventListener('message', async (e) => {
                const { id, videoPath, timestamp } = e.data;
                try {
                    const response = await fetch(videoPath);
                    const blob = await response.blob();
                    const url = URL.createObjectURL(blob);

                    const video = document.createElement('video');
                    video.crossOrigin = 'anonymous';
                    video.muted = true;
                    video.src = url;
                    video.currentTime = timestamp;

                    await new Promise((resolve, reject) => {
                        video.onloadeddata = resolve;
                        video.onerror = reject;
                        setTimeout(resolve, 1000);
                    });

                    const canvas = document.createElement('canvas');
                    const ctx = canvas.getContext('2d');
                    canvas.width = video.videoWidth;
                    canvas.height = video.videoHeight;
                    ctx.drawImage(video, 0, 0, video.videoWidth, video.videoHeight);

                    const thumbnail = canvas.toDataURL('image/jpeg', 0.8);
                    URL.revokeObjectURL(url);

                    self.postMessage({ id, thumbnail });
                } catch (error) {
                    self.postMessage({ id, error: error.message });
                }
            });
        `;

        try {
            const blob = new Blob([workerCode], { type: 'application/javascript' });
            return new Worker(URL.createObjectURL(blob));
        } catch (error) {
            console.warn('Web Workers not supported, falling back to main thread');
            return null;
        }
    }

    async getVideoThumbnailWorker(file, resourcePath) {
        if (this.thumbnailCache.has(file.path)) {
            return this.thumbnailCache.get(file.path);
        }

        const availableWorker = this.workerPool.find(w => !w.busy);
        if (!availableWorker) {
            return this.getVideoThumbnailFallback(file, resourcePath);
        }

        return new Promise((resolve) => {
            const id = `${file.path}-${Date.now()}`;
            availableWorker.busy = true;

            const messageHandler = (e) => {
                if (e.data.id === id) {
                    availableWorker.worker.removeEventListener('message', messageHandler);
                    availableWorker.busy = false;

                    if (e.data.thumbnail) {
                        this.thumbnailCache.set(file.path, e.data.thumbnail);
                        resolve(e.data.thumbnail);
                    } else {
                        resolve(this.getVideoThumbnailFallback(file, resourcePath));
                    }
                }
            };

            availableWorker.worker.addEventListener('message', messageHandler);
            availableWorker.worker.postMessage({
                id,
                videoPath: resourcePath,
                timestamp: 1
            });

            setTimeout(() => {
                availableWorker.worker.removeEventListener('message', messageHandler);
                availableWorker.busy = false;
                resolve(this.getVideoThumbnailFallback(file, resourcePath));
            }, 5000);
        });
    }

    async getVideoThumbnailFallback(file, resourcePath) {
        if (this.thumbnailCache.has(file.path)) {
            return this.thumbnailCache.get(file.path);
        }

        return new Promise((resolve) => {
            const video = document.createElement('video');
            const canvas = document.createElement('canvas');

            video.crossOrigin = 'anonymous';
            video.muted = true;
            video.src = resourcePath;
            video.currentTime = 1;

            let loaded = false;

            const cleanup = () => {
                if (!loaded) {
                    video.remove();
                    canvas.remove();
                    resolve(null);
                }
            };

            setTimeout(cleanup, 3000);

            video.onloadeddata = () => {
                loaded = true;
                try {
                    const ctx = canvas.getContext('2d');
                    canvas.width = video.videoWidth;
                    canvas.height = video.videoHeight;
                    ctx.drawImage(video, 0, 0, video.videoWidth, video.videoHeight);

                    const thumbnail = canvas.toDataURL('image/jpeg', 0.8);
                    this.thumbnailCache.set(file.path, thumbnail);

                    resolve(thumbnail);
                } catch (error) {
                    resolve(null);
                } finally {
                    video.remove();
                    canvas.remove();
                }
            };

            video.onerror = cleanup;
        });
    }

    async createGallery(el, config, ctx) {
        if (el._memoriesRendering) {
            el._memoriesPendingRefresh = true;
            return;
        }

        el._memoriesRendering = true;
        el.empty();
        el.ctx = ctx;
        el._memoriesConfig = config;
        el._memoriesCtx = ctx;
        this.activeGalleries.add(el);

        this.thumbnailCache.clear();
        this.pendingRequests.clear();

        const loadingIndicator = el.createEl('div', {
            cls: 'memories-gallery-loading',
            text: 'Loading gallery...'
        });

        try {
            const controller = new AbortController();
            ctx.containerEl.onNodeRemoved = () => controller.abort();

            const vaultMediaFiles = await this.loadMediaFiles(config.paths, controller.signal);
            const externalFiles = (config.externalUrls || [])
                .map(url => this.createExternalFile(url))
                .filter(Boolean);
            const allMediaFiles = [...vaultMediaFiles, ...externalFiles];

            if (allMediaFiles.length === 0) {
                loadingIndicator.remove();
                el.createEl('div', {
                    text: 'No media files found',
                    cls: 'memories-gallery-empty'
                });
                return;
            }

            const sortedFiles = this.sortFiles(allMediaFiles, config.sortOrder);
            loadingIndicator.remove();

            await this.renderGallery(el, sortedFiles, config, controller.signal);

        } catch (error) {
            if (error.name !== 'AbortError') {
                loadingIndicator.remove();
                el.createEl('div', {
                    text: `Error: ${error.message}`,
                    cls: 'memories-gallery-error'
                });
            }
        } finally {
            el._memoriesRendering = false;
            if (el._memoriesPendingRefresh) {
                el._memoriesPendingRefresh = false;
                if (el.isConnected) {
                    setTimeout(() => {
                        if (el.isConnected) {
                            this.refreshGalleryElement(el);
                        }
                    }, 0);
                }
            }
        }
    }

    async loadMediaFiles(paths, signal) {
        const allMediaFiles = [];

        if (paths.length === 1 && paths[0] === './') {
            const rootFolder = this.app.vault.getRoot();
            allMediaFiles.push(...this.getAllMediaFromRoot(rootFolder));
        } else {
            for (const folderPath of paths) {
                if (signal.aborted) break;

                const folder = this.app.vault.getAbstractFileByPath(folderPath);
                if (!folder) continue;

                if (folder instanceof TFolder) {
                    const mediaFiles = this.getMediaFiles(folder);
                    allMediaFiles.push(...mediaFiles);
                }
            }
        }

        return allMediaFiles;
    }

    async renderGallery(el, files, config, signal) {
        const galleryContainer = el.createEl('div', { cls: 'memories-media-gallery-container' });
        galleryContainer.ctx = el.ctx;
        galleryContainer._config = config;

        const infoBar = galleryContainer.createEl('div', { cls: 'memories-gallery-info-bar' });

        const leftInfo = infoBar.createEl('div', { cls: 'memories-gallery-info-left' });
        const rightActions = infoBar.createEl('div', { cls: 'memories-gallery-info-right' });

        const totalBytes = files.reduce((sum, file) => sum + ((file.stat && file.stat.size) || 0), 0);
        const totalSize = this.formatFileSize(totalBytes);

        const totalFilesItem = leftInfo.createEl('div', { cls: 'memories-info-item' });
        totalFilesItem.createEl('span', {
            cls: 'memories-info-icon',
            text: '🖼️'
        });
        totalFilesItem.createEl('span', {
            cls: 'memories-info-text',
            text: `${files.length} files`
        });

        const totalSizeItem = leftInfo.createEl('div', { cls: 'memories-info-item' });
        totalSizeItem.createEl('span', {
            cls: 'memories-info-icon',
            text: '💾'
        });
        totalSizeItem.createEl('span', {
            cls: 'memories-info-text',
            text: totalSize
        });

        if (config.displayType === 'compact') {
            const showingItem = leftInfo.createEl('div', { cls: 'memories-info-item' });
            showingItem.createEl('span', {
                cls: 'memories-info-icon',
                text: '👁️'
            });
            showingItem.createEl('span', {
                cls: 'memories-info-text',
                text: `Showing ${Math.min(files.length, config.limit)}`
            });
        }

        this.createUploadButton(rightActions, config, files, galleryContainer);

        const grid = galleryContainer.createEl('div', { cls: 'memories-media-gallery-grid' });
        grid.style.setProperty('--memories-grid-size', `${config.gridSize}px`);

        const filesToDisplay = config.displayType === 'compact' ?
            files.slice(0, config.limit) :
            files;

        grid.dataset.allFiles = JSON.stringify(files.map(f => ({
            name: f.name,
            path: f.path,
            external: !!f.external,
            url: f.url || null,
            videoId: f.videoId || null
        })));

        await this.renderBatchItems(grid, filesToDisplay, config, signal, 0);
    }

    async renderBatchItems(container, files, config, signal, startIndex = 0) {
        const batchSize = config.batchSize || 10;
        const endIndex = Math.min(startIndex + batchSize, files.length);

        for (let i = startIndex; i < endIndex; i++) {
            if (signal.aborted) return;

            const file = files[i];
            const item = container.createEl('div', { cls: 'memories-gallery-item' });

            if (config.enableLazyLoad) {
                item.dataset.file = JSON.stringify({
                    name: file.name,
                    path: file.path,
                    external: !!file.external,
                    url: file.url || null,
                    videoId: file.videoId || null,
                    index: i
                });
                item.classList.add('lazy-load');

                const placeholder = item.createEl('div', { cls: 'memories-gallery-placeholder' });
                placeholder.createEl('span', { text: this.getFileTypeIcon(file.name, file) });

                this.intersectionObserver.observe(item);
            } else {
                const grid = container.closest('.memories-media-gallery-grid');
                let allMediaFiles = [file];
                if (grid && grid.dataset.allFiles) {
                    allMediaFiles = JSON.parse(grid.dataset.allFiles)
                        .map(fileInfo => this.resolveMediaFile(fileInfo))
                        .filter(Boolean);
                }
                await this.loadMediaElement(item, file, i, allMediaFiles);
            }
        }

        if (endIndex < files.length && !signal.aborted) {
            await new Promise(resolve => setTimeout(resolve, 0));
            await this.renderBatchItems(container, files, config, signal, endIndex);
        }
    }

    initIntersectionObserver() {
        this.intersectionObserver = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    const item = entry.target;
                    this.loadMediaElement(item).catch(console.error);
                    this.intersectionObserver.unobserve(item);
                }
            });
        }, {
            rootMargin: '100px 0px',
            threshold: 0.1
        });
    }

    async loadMediaElement(element, file = null, index = null, allMediaFiles = null) {
        if (!file && element.dataset.file) {
            const fileData = JSON.parse(element.dataset.file);
            file = this.resolveMediaFile(fileData);
            index = fileData.index;

            const grid = element.closest('.memories-media-gallery-grid');
            if (grid && grid.dataset.allFiles) {
                allMediaFiles = JSON.parse(grid.dataset.allFiles)
                    .map(fileInfo => this.resolveMediaFile(fileInfo))
                    .filter(Boolean);
            } else if (fileData.allFiles) {
                allMediaFiles = fileData.allFiles
                    .map(fileInfo => this.resolveMediaFile(fileInfo))
                    .filter(Boolean);
            }
        }

        if (!file) return;

        const requestKey = file.path;
        if (this.pendingRequests.has(requestKey)) {
            return;
        }

        this.pendingRequests.set(requestKey, true);

        try {
            element.empty();
            element.classList.remove('lazy-load');

            if (file.external) {
                if (file.videoId) {
                    this.loadYouTubeElement(element, file, allMediaFiles, index);
                } else if (this.isDirectVideoUrl(file.url)) {
                    this.loadExternalVideoElement(element, file, allMediaFiles, index);
                } else {
                    this.loadExternalLinkElement(element, file, allMediaFiles, index);
                }
                return;
            }

            const resourcePath = this.app.vault.getResourcePath(file);

            if (this.isImage(file.name)) {
                await this.loadImageElement(element, file, resourcePath, allMediaFiles, index);
            } else if (this.isVideo(file.name)) {
                await this.loadVideoElement(element, file, resourcePath, allMediaFiles, index);
            } else if (this.isAudio(file.name)) {
                this.loadAudioElement(element, file, allMediaFiles, index);
            } else if (this.isPdf(file.name)) {
                this.loadDocumentElement(element, file, '📕', allMediaFiles, index);
            } else if (this.isMarkdown(file.name)) {
                this.loadDocumentElement(element, file, '📝', allMediaFiles, index);
            }
        } catch (error) {
            console.error('Error loading media element:', error);
            this.showErrorState(element, file.name);
        } finally {
            this.pendingRequests.delete(requestKey);
        }
    }

    async loadImageElement(element, file, resourcePath, allMediaFiles, index) {
        const img = element.createEl('img', {
            attr: {
                src: resourcePath,
                alt: file.name,
                loading: 'lazy'
            }
        });

        requestIdleCallback(() => {
            this.registerDomEvent(img, 'click', () => {
                const galleryContainer = element.closest('.memories-media-gallery-container');
                openMediaLightbox(this.app, allMediaFiles || [file], index || 0, () => {
                    this.refreshCurrentGallery(galleryContainer);
                }, galleryContainer);
            });
        });
    }

    async loadVideoElement(element, file, resourcePath, allMediaFiles, index) {
        const container = element.createEl('div', { cls: 'memories-video-thumbnail-container' });

        try {
            const thumbnail = await this.getVideoThumbnailWorker(file, resourcePath);

            if (thumbnail) {
                container.createEl('img', {
                    attr: {
                        src: thumbnail,
                        alt: file.name,
                        loading: 'lazy'
                    }
                });
            } else {
                container.createEl('video', {
                    attr: {
                        src: resourcePath,
                        muted: true,
                        preload: 'metadata'
                    }
                });
            }
        } catch (error) {
            container.createEl('video', {
                attr: {
                    src: resourcePath,
                    muted: true,
                    preload: 'metadata'
                }
            });
        }

        const playIcon = container.createEl('div', { cls: 'memories-video-play-icon' });
        playIcon.setText('▶');

        requestIdleCallback(() => {
            this.registerDomEvent(element, 'click', () => {
                const galleryContainer = element.closest('.memories-media-gallery-container');
                openMediaLightbox(this.app, allMediaFiles || [file], index || 0, () => {
                    this.refreshCurrentGallery(galleryContainer);
                }, galleryContainer);
            });
        });
    }

    loadAudioElement(element, file, allMediaFiles, index) {
        const container = element.createEl('div', { cls: 'memories-audio-thumbnail-container' });
        const icon = container.createEl('div', { cls: 'memories-audio-icon' });
        icon.setText('🎵');

        const fileName = container.createEl('div', { cls: 'memories-audio-filename' });
        fileName.textContent = file.name;

        requestIdleCallback(() => {
            this.registerDomEvent(container, 'click', () => {
                const galleryContainer = element.closest('.memories-media-gallery-container');
                openMediaLightbox(this.app, allMediaFiles || [file], index || 0, () => {
                    this.refreshCurrentGallery(galleryContainer);
                }, galleryContainer);
            });
        });
    }

    loadDocumentElement(element, file, iconText, allMediaFiles, index) {
        const container = element.createEl('div', { cls: 'memories-document-thumbnail-container' });
        const icon = container.createEl('div', { cls: 'memories-document-icon' });
        icon.setText(iconText);

        const fileName = container.createEl('div', { cls: 'memories-document-filename' });
        fileName.textContent = file.name;

        requestIdleCallback(() => {
            this.registerDomEvent(container, 'click', () => {
                const galleryContainer = element.closest('.memories-media-gallery-container');
                openMediaLightbox(this.app, allMediaFiles || [file], index || 0, () => {
                    this.refreshCurrentGallery(galleryContainer);
                }, galleryContainer);
            });
        });
    }

    loadYouTubeElement(element, file, allMediaFiles, index) {
        const container = element.createEl('div', { cls: 'memories-video-thumbnail-container' });
        const img = container.createEl('img', {
            attr: {
                src: `https://i.ytimg.com/vi/${file.videoId}/hqdefault.jpg`,
                alt: file.name,
                loading: 'lazy'
            }
        });
        img.addEventListener('error', () => {
            img.remove();
            const fallback = container.createEl('div', { cls: 'memories-gallery-placeholder' });
            fallback.setText('▶');
        });

        const playIcon = container.createEl('div', { cls: 'memories-video-play-icon' });
        playIcon.setText('▶');

        requestIdleCallback(() => {
            this.registerDomEvent(element, 'click', () => {
                const galleryContainer = element.closest('.memories-media-gallery-container');
                openMediaLightbox(this.app, allMediaFiles || [file], index || 0, () => {
                    this.refreshCurrentGallery(galleryContainer);
                }, galleryContainer);
            });
        });
    }

    loadExternalVideoElement(element, file, allMediaFiles, index) {
        const container = element.createEl('div', { cls: 'memories-video-thumbnail-container' });
        container.createEl('video', {
            attr: {
                src: file.url,
                muted: true,
                preload: 'metadata'
            }
        });

        const playIcon = container.createEl('div', { cls: 'memories-video-play-icon' });
        playIcon.setText('▶');

        requestIdleCallback(() => {
            this.registerDomEvent(element, 'click', () => {
                const galleryContainer = element.closest('.memories-media-gallery-container');
                openMediaLightbox(this.app, allMediaFiles || [file], index || 0, () => {
                    this.refreshCurrentGallery(galleryContainer);
                }, galleryContainer);
            });
        });
    }

    loadExternalLinkElement(element, file, allMediaFiles, index) {
        this.loadDocumentElement(element, file, '🔗', allMediaFiles, index);
    }

    async refreshCurrentGallery(galleryContainer) {
        if (!galleryContainer) return;

        try {
            const parentEl = galleryContainer.parentElement;
            const config = galleryContainer._config;
            const ctx = galleryContainer.ctx;

            if (parentEl && config && ctx) {
                galleryContainer.classList.add('memories-gallery-refreshing');

                const scrollPos = window.scrollY;

                parentEl.empty();
                await this.createGallery(parentEl, config, ctx);

                window.scrollTo(0, scrollPos);

                galleryContainer.classList.remove('memories-gallery-refreshing');
            }
        } catch (error) {
            console.error('Error refreshing gallery:', error);
            if (galleryContainer) {
                galleryContainer.classList.remove('memories-gallery-refreshing');
            }
        }
    }

    showErrorState(element, filename) {
        element.empty();
        const errorDiv = element.createEl('div', { cls: 'memories-gallery-error-state' });
        errorDiv.createEl('div', { text: '❌' });
        errorDiv.createEl('div', {
            text: filename,
            cls: 'memories-gallery-error-filename'
        });
    }

    getAllMediaFromRoot(folder) {
        const mediaFiles = [];

        const traverse = (currentFolder) => {
            if (!(currentFolder instanceof TFolder)) return;

            for (const child of currentFolder.children) {
                if (child instanceof TFolder) {
                    traverse(child);
                } else if (child instanceof TFile) {
                    if (this.isMediaFile(child.name)) {
                        mediaFiles.push(child);
                    }
                }
            }
        };

        traverse(folder);
        return mediaFiles;
    }

    getMediaFiles(folder) {
        const mediaFiles = [];

        if (!(folder instanceof TFolder)) {
            return mediaFiles;
        }

        for (const child of folder.children) {
            if (child instanceof TFile && this.isMediaFile(child.name)) {
                mediaFiles.push(child);
            }
        }

        return mediaFiles;
    }

    isMediaFile(filename) {
        return this.isImage(filename) || this.isVideo(filename) || this.isAudio(filename) ||
            this.isPdf(filename) || this.isMarkdown(filename);
    }

    isImage(filename) {
        const ext = filename.split('.').pop().toLowerCase();
        return ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'svg', 'webp', 'tiff', 'tif', 'avif', 'heic', 'heif', 'ico'].includes(ext);
    }

    isVideo(filename) {
        const ext = filename.split('.').pop().toLowerCase();
        return ['mp4', 'webm', 'ogv', 'mov', 'avi', 'mkv', 'flv', 'wmv', '3gp', 'm4v', 'mpg', 'mpeg', 'm2v', 'asf'].includes(ext);
    }

    isAudio(filename) {
        const ext = filename.split('.').pop().toLowerCase();
        return ['mp3', 'wav', 'flac', 'ogg', 'aac', 'm4a', 'wma', 'opus', 'aiff', 'au'].includes(ext);
    }

    isPdf(filename) {
        const ext = filename.split('.').pop().toLowerCase();
        return ext === 'pdf';
    }

    isMarkdown(filename) {
        const ext = filename.split('.').pop().toLowerCase();
        return ['md', 'markdown'].includes(ext);
    }

    getFileTypeIcon(filename, file = null) {
        if (file && file.external) return file.videoId ? '🎬' : '🔗';
        if (this.isImage(filename)) return '🖼️';
        if (this.isVideo(filename)) return '🎬';
        if (this.isAudio(filename)) return '🎵';
        if (this.isPdf(filename)) return '📕';
        if (this.isMarkdown(filename)) return '📝';
        return '📄';
    }

    sortFiles(files, sortOrder) {
        switch (sortOrder) {
            case 'date-asc':
                return files.sort((a, b) => a.stat.mtime - b.stat.mtime);
            case 'date-desc':
                return files.sort((a, b) => b.stat.mtime - a.stat.mtime);
            case 'random':
                return this.shuffleArray([...files]);
            case 'name-asc':
            default:
                return files.sort((a, b) => a.name.localeCompare(b.name));
        }
    }

    shuffleArray(array) {
        for (let i = array.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [array[i], array[j]] = [array[j], array[i]];
        }
        return array;
    }

    createUploadButton(container, config, files, galleryContainer) {
        const uploadBtn = container.createEl('button', {
            text: '📤 Upload media',
            cls: 'memories-gallery-upload-btn'
        });

        this.registerDomEvent(uploadBtn, 'click', () => {
            this.showUploadForm(config, files, galleryContainer);
        });
    }

    showUploadForm(config, files, galleryContainer) {
        const overlay = document.createElement('div');
        overlay.className = 'memories-upload-form-overlay';

        const form = document.createElement('div');
        form.className = 'memories-upload-form';

        const title = form.createEl('h3');
        title.textContent = 'Upload media files';

        const pathSection = form.createEl('div');
        pathSection.className = 'memories-upload-path-section';
        pathSection.createEl('label', { text: 'Destination folder:' });

        const pathSelect = pathSection.createEl('select');
        pathSelect.className = 'memories-upload-path-select';

        config.paths.forEach(path => {
            const option = pathSelect.createEl('option');
            option.value = path;
            option.textContent = path;
        });

        const dropArea = form.createEl('div');
        dropArea.className = 'memories-upload-drop-area';

        const dropContent = dropArea.createEl('div', { cls: 'memories-drop-area-content' });
        dropContent.createEl('div', { cls: 'memories-drop-icon', text: '📁' });
        dropContent.createEl('p', { text: 'Drag and drop files here or click to browse' });
        dropContent.createEl('p', { cls: 'memories-drop-hint', text: 'Supports: images, videos, audio, PDF, Markdown' });
        dropContent.createEl('p', { cls: 'memories-drop-hint', text: 'Or press Ctrl+V to paste from clipboard' });

        const buttonSection = form.createEl('div');
        buttonSection.className = 'memories-upload-button-section';

        const cancelBtn = buttonSection.createEl('button', {
            text: 'Cancel',
            cls: 'memories-upload-cancel-btn'
        });

        const uploadBtn = buttonSection.createEl('button', {
            text: 'Upload files',
            cls: 'memories-upload-confirm-btn'
        });
        uploadBtn.disabled = true;

        form.appendChild(pathSection);
        form.appendChild(dropArea);
        form.appendChild(buttonSection);
        overlay.appendChild(form);
        document.body.appendChild(overlay);

        this.setupUploadHandlers(form, dropArea, pathSelect, uploadBtn, cancelBtn, overlay, config, galleryContainer);
    }

    setupUploadHandlers(form, dropArea, pathSelect, uploadBtn, cancelBtn, overlay, config, galleryContainer) {
        let selectedFiles = [];

        this.registerDomEvent(dropArea, 'click', () => {
            const fileInput = document.createElement('input');
            fileInput.type = 'file';
            fileInput.multiple = true;
            fileInput.accept = 'image/*,video/*,audio/*,.pdf,.md,.markdown';
            fileInput.addEventListener('change', (e) => {
                const newFiles = Array.from(e.target.files);
                selectedFiles = [...selectedFiles, ...newFiles];
                this.updateDropArea(dropArea, selectedFiles);
                this.updateFileList(form, selectedFiles);
                uploadBtn.disabled = selectedFiles.length === 0;
            });
            fileInput.click();
        });

        this.registerDomEvent(dropArea, 'dragover', (e) => {
            e.preventDefault();
            dropArea.classList.add('dragover');
        });

        this.registerDomEvent(dropArea, 'dragleave', () => {
            dropArea.classList.remove('dragover');
        });

        this.registerDomEvent(dropArea, 'drop', (e) => {
            e.preventDefault();
            dropArea.classList.remove('dragover');
            const newFiles = Array.from(e.dataTransfer.files);
            selectedFiles = [...selectedFiles, ...newFiles];
            this.updateDropArea(dropArea, selectedFiles);
            this.updateFileList(form, selectedFiles);
            uploadBtn.disabled = selectedFiles.length === 0;
        });

        const pasteHandler = (e) => {
            // Only handle paste if form overlay still exists in DOM
            if (!document.body.contains(overlay)) return;

            if (e.clipboardData && e.clipboardData.files.length > 0) {
                const newFiles = Array.from(e.clipboardData.files);
                selectedFiles = [...selectedFiles, ...newFiles];
                this.updateDropArea(dropArea, selectedFiles);
                this.updateFileList(form, selectedFiles);
                uploadBtn.disabled = selectedFiles.length === 0;
                e.preventDefault();
            }
        };

        // Register paste event using Plugin API - will auto-cleanup on plugin unload
        this.registerDomEvent(document, 'paste', pasteHandler);

        this.registerDomEvent(cancelBtn, 'click', () => {
            overlay.remove();
        });

        this.registerDomEvent(uploadBtn, 'click', async () => {
            if (selectedFiles.length > 0) {
                await this.handleFileUpload(selectedFiles, pathSelect.value, config, galleryContainer);
                overlay.remove();
            }
        });

        this.registerDomEvent(overlay, 'click', (e) => {
            if (e.target === overlay) {
                overlay.remove();
            }
        });

        this.updateFileList(form, selectedFiles);
    }

    updateDropArea(dropArea, files) {
        dropArea.empty();

        const content = dropArea.createEl('div');
        content.className = 'memories-drop-area-content';

        if (files.length > 0) {
            content.createEl('div', { cls: 'memories-drop-icon', text: '✅' });
            content.createEl('p', { text: `${files.length} file(s) selected` });
            content.createEl('p', {
                cls: 'memories-drop-hint',
                text: 'Click to select more files or drag and drop additional files'
            });
        } else {
            content.createEl('div', { cls: 'memories-drop-icon', text: '📁' });
            content.createEl('p', { text: 'Drag and drop files here or click to browse' });
            content.createEl('p', {
                cls: 'memories-drop-hint',
                text: 'Supports: Images, Videos, Audio, PDF, Markdown'
            });
            content.createEl('p', {
                cls: 'memories-drop-hint',
                text: 'Or press Ctrl+V to paste from clipboard'
            });
        }

        if (files.length > 0) {
            dropArea.classList.add('has-files');

            const fileListContainer = dropArea.parentElement.querySelector('.memories-upload-file-list-container');
            if (!fileListContainer) {
                const newFileListContainer = document.createElement('div');
                newFileListContainer.className = 'memories-upload-file-list-container';
                dropArea.parentElement.insertBefore(newFileListContainer, dropArea.nextSibling);
            }

            this.updateFileList(dropArea.parentElement, files);
        } else {
            dropArea.classList.remove('has-files');
            const fileListContainer = dropArea.parentElement.querySelector('.memories-upload-file-list-container');
            if (fileListContainer) {
                fileListContainer.remove();
            }
        }
    }

    updateFileList(container, files) {
        let fileListContainer = container.querySelector('.memories-upload-file-list-container');
        if (!fileListContainer) {
            fileListContainer = document.createElement('div');
            fileListContainer.className = 'memories-upload-file-list-container';
            const dropArea = container.querySelector('.memories-upload-drop-area');
            container.insertBefore(fileListContainer, dropArea.nextSibling);
        }

        fileListContainer.empty();

        const title = fileListContainer.createEl('div');
        title.className = 'memories-upload-file-list-title';
        title.textContent = 'Selected files:';

        const fileList = fileListContainer.createEl('div');
        fileList.className = 'memories-upload-file-list';

        files.forEach((file, index) => {
            const fileItem = fileList.createEl('div');
            fileItem.className = 'memories-upload-file-item';

            const fileIcon = fileItem.createEl('span');
            fileIcon.className = 'memories-upload-file-icon';
            fileIcon.textContent = this.getFileTypeIcon(file.name);

            const fileName = fileItem.createEl('span');
            fileName.textContent = file.name;
            fileName.className = 'memories-upload-file-name';

            const fileSize = fileItem.createEl('span');
            fileSize.className = 'memories-upload-file-size';
            fileSize.textContent = this.formatFileSize(file.size);

            const removeBtn = fileItem.createEl('button');
            removeBtn.textContent = '✕';
            removeBtn.className = 'memories-upload-remove-file';
            this.registerDomEvent(removeBtn, 'click', (e) => {
                e.stopPropagation();
                files.splice(index, 1);
                this.updateDropArea(container.querySelector('.memories-upload-drop-area'), files);
            });
        });
    }

    formatFileSize(bytes) {
        if (!bytes || bytes <= 0) return '0 Bytes';
        const k = 1024;
        const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));

        let size = parseFloat((bytes / Math.pow(k, i)).toFixed(2));
        let unit = sizes[i];

        if (unit === 'GB' || unit === 'TB') {
            size = Math.round(size * 10) / 10;
        }

        return `${size} ${unit}`;
    }

    async handleFileUpload(files, targetPath, config, galleryContainer) {
        const loadingIndicator = galleryContainer.createEl('div', {
            cls: 'memories-upload-loading',
            text: `Uploading ${files.length} file(s)...`
        });

        try {
            for (const file of files) {
                await this.saveFileToVault(file, targetPath);
            }

            loadingIndicator.remove();
            await this.refreshGallery(galleryContainer, config);

        } catch (error) {
            loadingIndicator.remove();
            console.error('Upload error:', error);
            new Notice('Error uploading files: ' + error.message);
        }
    }

    async saveFileToVault(file, targetPath) {
        const arrayBuffer = await file.arrayBuffer();
        const fileName = this.getUniqueFileName(targetPath, file.name);
        const fullPath = `${targetPath}/${fileName}`;

        await this.app.vault.createBinary(fullPath, arrayBuffer);
    }

    getUniqueFileName(folderPath, fileName) {
        const fileExtension = fileName.split('.').pop();
        const baseName = fileName.substring(0, fileName.length - fileExtension.length - 1);

        let newName = fileName;
        let counter = 1;

        while (this.app.vault.getAbstractFileByPath(`${folderPath}/${newName}`)) {
            newName = `${baseName}_${counter}.${fileExtension}`;
            counter++;
        }

        return newName;
    }

    async refreshGallery(container, config) {
        const parentEl = container.parentElement;
        const ctx = parentEl.ctx;

        parentEl.empty();
        await this.createGallery(parentEl, config, ctx);
    }

    queueVaultRefresh(oldPath, newPath) {
        this.pendingVaultChanges.push({ oldPath, newPath });

        if (this.vaultRefreshTimer) {
            clearTimeout(this.vaultRefreshTimer);
        }

        this.vaultRefreshTimer = setTimeout(() => {
            this.vaultRefreshTimer = null;
            const changes = this.pendingVaultChanges;
            this.pendingVaultChanges = [];
            this.refreshGalleriesForChanges(changes);
        }, 150);
    }

    isGalleryAffected(config, changedPath) {
        if (!changedPath || !config || !Array.isArray(config.paths)) return false;

        if (config.paths.includes('./')) return true;

        const path = normalizePath(changedPath);

        return config.paths.some(folderPath => {
            if (!folderPath || folderPath === './' || folderPath === '/') return true;
            const folder = normalizePath(folderPath).replace(/\/+$/, '');
            return path === folder || path.startsWith(folder + '/') || folder.startsWith(path + '/');
        });
    }

    refreshGalleriesForChanges(changes) {
        for (const el of Array.from(this.activeGalleries)) {
            if (!el.isConnected) {
                this.activeGalleries.delete(el);
                continue;
            }

            const config = el._memoriesConfig;
            if (!config) continue;

            const affected = changes.some(change =>
                this.isGalleryAffected(config, change.oldPath) ||
                this.isGalleryAffected(config, change.newPath)
            );

            if (affected) {
                this.refreshGalleryElement(el);
            }
        }
    }

    async refreshGalleryElement(el) {
        if (!el || !el.isConnected || !el._memoriesConfig || !el._memoriesCtx) return;
        await this.createGallery(el, el._memoriesConfig, el._memoriesCtx);
    }

    createExternalFile(url, name = null) {
        if (!url || !/^https?:\/\//i.test(url)) return null;

        const videoId = this.extractYouTubeId(url);
        let fileName = name;

        if (!fileName) {
            if (videoId) {
                fileName = `YouTube: ${videoId}`;
            } else {
                try {
                    const parsed = new URL(url);
                    fileName = decodeURIComponent(parsed.pathname.split('/').pop() || '') || parsed.hostname;
                } catch (error) {
                    fileName = url;
                }
            }
        }

        return {
            name: fileName,
            path: url,
            url: url,
            videoId: videoId,
            external: true,
            stat: { size: 0, mtime: 0 }
        };
    }

    extractYouTubeId(url) {
        const patterns = [
            /youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/)([A-Za-z0-9_-]{11})/,
            /youtu\.be\/([A-Za-z0-9_-]{11})/
        ];

        for (const pattern of patterns) {
            const match = url.match(pattern);
            if (match) return match[1];
        }

        return null;
    }

    resolveMediaFile(fileInfo) {
        if (!fileInfo) return null;
        if (fileInfo.external) {
            return this.createExternalFile(fileInfo.url || fileInfo.path, fileInfo.name);
        }
        return this.app.vault.getAbstractFileByPath(fileInfo.path);
    }

    isDirectVideoUrl(url) {
        if (!url) return false;
        try {
            const pathname = new URL(url).pathname;
            return this.isVideo(pathname);
        } catch (error) {
            return false;
        }
    }

    onunload() {
        const lightbox = document.getElementById('memories-lightbox-overlay');
        if (lightbox) lightbox.remove();

        if (this.intersectionObserver) {
            this.intersectionObserver.disconnect();
        }

        this.workerPool.forEach(workerInfo => {
            workerInfo.worker.terminate();
        });
        this.workerPool = [];

        this.thumbnailCache.clear();
        this.pendingRequests.clear();

        if (this.vaultRefreshTimer) {
            clearTimeout(this.vaultRefreshTimer);
            this.vaultRefreshTimer = null;
        }

        this.activeGalleries.clear();
        this.pendingVaultChanges = [];
    }
}

function deleteCurrentFile(state) {
    const currentFile = state.mediaFiles[state.currentIndex];
    if (!currentFile || currentFile.external) return;

    if (confirm(`Are you sure you want to delete "${currentFile.name}"?`)) {
        try {
            state.app.fileManager.trashFile(currentFile);

            state.mediaFiles.splice(state.currentIndex, 1);

            if (state.mediaFiles.length === 0) {
                closeLightbox(state);
                new Notice('File deleted. Gallery is now empty.');
            } else {
                state.currentIndex = Math.min(state.currentIndex, state.mediaFiles.length - 1);
                updateMedia(state, state.fileLink, state.fileMeta);
                updateThumbnails(state);
                new Notice('File deleted successfully.');
            }

            if (state.galleryContainer && state.onFileDeleted) {
                setTimeout(() => {
                    state.onFileDeleted();
                }, 100);
            }

        } catch (error) {
            console.error('Error deleting file:', error);
            new Notice('Error deleting file: ' + error.message);
        }
    }
}

function updateThumbnails(state) {
    const thumbContainer = document.getElementById('memories-lightbox-thumbnails');
    if (!thumbContainer) return;

    thumbContainer.empty();

    for (let i = 0; i < state.mediaFiles.length; i++) {
        const file = state.mediaFiles[i];
        const thumb = document.createElement('div');
        thumb.className = 'memories-lightbox-thumb';
        thumb.dataset.index = i;

        appendThumbnailContent(thumb, state.app, file);

        thumb.addEventListener('click', () => {
            state.currentIndex = i;
            state.randomMode = false;
            updateRandomButton(state, state.randomBtn);
            updateMedia(state, state.fileLink, state.fileMeta);
        });

        thumbContainer.appendChild(thumb);
    }
}

function openMediaLightbox(app, mediaFiles, startIndex, onFileDeleted, galleryContainer) {
    const existing = document.getElementById('memories-lightbox-overlay');
    if (existing) {
        existing.dispatchEvent(new Event('cleanup'));
        existing.remove();
    }

    const component = new Component();
    component.load();

    const state = {
        currentIndex: startIndex,
        randomMode: false,
        mediaFiles: mediaFiles,
        app: app,
        slideshowInterval: null,
        slideshowActive: false,
        onFileDeleted: onFileDeleted,
        galleryContainer: galleryContainer,
        component: component,
        scope: new Scope()
    };

    const overlay = document.createElement('div');
    overlay.id = 'memories-lightbox-overlay';

    const topBar = document.createElement('div');
    topBar.className = 'memories-lightbox-topbar';

    const leftControls = document.createElement('div');
    leftControls.className = 'memories-lightbox-controls-left';

    const randomBtn = document.createElement('button');
    randomBtn.className = 'memories-lightbox-random-btn';
    randomBtn.textContent = '🎲 Random shuffle';
    randomBtn.addEventListener('click', () => toggleRandom(state, randomBtn));

    const slideshowContainer = document.createElement('div');
    slideshowContainer.className = 'memories-lightbox-slideshow-container';

    const intervalInput = document.createElement('input');
    intervalInput.type = 'number';
    intervalInput.className = 'memories-lightbox-interval-input';
    intervalInput.value = '3';
    intervalInput.min = '1';
    intervalInput.max = '60';
    intervalInput.placeholder = 'sec';

    const slideshowBtn = document.createElement('button');
    slideshowBtn.className = 'memories-lightbox-slideshow-btn';
    slideshowBtn.textContent = '▶ Start slideshow';
    slideshowBtn.addEventListener('click', () => toggleSlideshow(state, slideshowBtn, intervalInput));

    slideshowContainer.appendChild(intervalInput);
    slideshowContainer.appendChild(slideshowBtn);

    leftControls.appendChild(randomBtn);
    leftControls.appendChild(slideshowContainer);

    const rightControls = document.createElement('div');
    rightControls.className = 'memories-lightbox-controls-right';

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'memories-lightbox-delete-btn';
    deleteBtn.textContent = '🗑️ Delete file';
    deleteBtn.addEventListener('click', () => deleteCurrentFile(state));

    const fileInfo = document.createElement('div');
    fileInfo.className = 'memories-lightbox-file-info';

    const fileLink = document.createElement('a');
    fileLink.className = 'memories-lightbox-file-link';
    fileLink.textContent = mediaFiles[startIndex].name;
    fileLink.href = '#';
    fileLink.addEventListener('click', (e) => {
        e.preventDefault();
        openFileInExplorer(app, state);
    });

    const fileMeta = document.createElement('div');
    fileMeta.className = 'memories-lightbox-file-meta';
    updateFileMeta(fileMeta, mediaFiles[startIndex]);

    fileInfo.appendChild(fileMeta);
    fileInfo.appendChild(fileLink);

    const infoDiv = document.createElement('div');
    infoDiv.className = 'memories-lightbox-close-box';
    infoDiv.addEventListener('click', () => closeLightbox(state));

    const closeBtn = document.createElement('button');
    closeBtn.className = 'memories-lightbox-close-btn';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => closeLightbox(state));

    rightControls.appendChild(fileInfo);
    rightControls.appendChild(deleteBtn);
    infoDiv.appendChild(closeBtn);
    rightControls.appendChild(infoDiv);

    topBar.appendChild(leftControls);
    topBar.appendChild(rightControls);

    const mainArea = document.createElement('div');
    mainArea.className = 'memories-lightbox-main';

    const mediaContainer = document.createElement('div');
    mediaContainer.className = 'memories-lightbox-media-container';
    mediaContainer.id = 'memories-lightbox-media-container';

    const prevBtn = document.createElement('button');
    prevBtn.className = 'memories-lightbox-nav memories-lightbox-prev';
    const prevArrow = document.createElement('span');
    prevArrow.textContent = '‹';
    prevBtn.appendChild(prevArrow);
    prevBtn.addEventListener('click', () => navigate(state, -1));

    const nextBtn = document.createElement('button');
    nextBtn.className = 'memories-lightbox-nav memories-lightbox-next';
    const nextArrow = document.createElement('span');
    nextArrow.textContent = '›';
    nextBtn.appendChild(nextArrow);
    nextBtn.addEventListener('click', () => navigate(state, 1));

    mainArea.appendChild(prevBtn);
    mainArea.appendChild(mediaContainer);
    mainArea.appendChild(nextBtn);

    const thumbContainer = document.createElement('div');
    thumbContainer.className = 'memories-lightbox-thumbnails';
    thumbContainer.id = 'memories-lightbox-thumbnails';

    for (let i = 0; i < mediaFiles.length; i++) {
        const file = mediaFiles[i];
        const thumb = document.createElement('div');
        thumb.className = 'memories-lightbox-thumb';
        thumb.dataset.index = i;

        appendThumbnailContent(thumb, app, file);

        thumb.addEventListener('click', () => {
            state.currentIndex = i;
            state.randomMode = false;
            updateRandomButton(state, randomBtn);
            updateMedia(state, fileLink, fileMeta);
        });

        thumbContainer.appendChild(thumb);
    }

    let isDragging = false;
    let startX;
    let scrollLeft;

    thumbContainer.addEventListener('mousedown', (e) => {
        isDragging = true;
        thumbContainer.classList.add('dragging');
        startX = e.pageX - thumbContainer.offsetLeft;
        scrollLeft = thumbContainer.scrollLeft;
    });

    thumbContainer.addEventListener('mouseleave', () => {
        isDragging = false;
        thumbContainer.classList.remove('dragging');
    });

    thumbContainer.addEventListener('mouseup', () => {
        isDragging = false;
        thumbContainer.classList.remove('dragging');
    });

    thumbContainer.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        e.preventDefault();
        const x = e.pageX - thumbContainer.offsetLeft;
        const walk = (x - startX) * 2;
        thumbContainer.scrollLeft = scrollLeft - walk;
    });

    thumbContainer.addEventListener('wheel', (e) => {
        e.preventDefault();
        thumbContainer.scrollLeft += e.deltaY * 2;

        thumbContainer.classList.add('scrolling');
        clearTimeout(thumbContainer.scrollTimeout);
        thumbContainer.scrollTimeout = setTimeout(() => {
            thumbContainer.classList.remove('scrolling');
        }, 150);
    });

    thumbContainer.addEventListener('click', (e) => {
        if (isDragging) {
            e.preventDefault();
            e.stopPropagation();
        }
    });

    overlay.appendChild(topBar);
    overlay.appendChild(mainArea);
    overlay.appendChild(thumbContainer);
    document.body.appendChild(overlay);

    state.randomBtn = randomBtn;
    state.slideshowBtn = slideshowBtn;
    state.deleteBtn = deleteBtn;
    state.fileLink = fileLink;
    state.fileMeta = fileMeta;
    state.intervalInput = intervalInput;

    updateMedia(state, fileLink, fileMeta);

    state.scope.register([], 'ArrowLeft', () => { navigate(state, -1); return false; });
    state.scope.register([], 'ArrowRight', () => { navigate(state, 1); return false; });
    state.scope.register([], 'Escape', () => { closeLightbox(state); return false; });
    state.scope.register([], 'Space', () => { toggleSlideshow(state, slideshowBtn, intervalInput); return false; });

    const wheelHandler = (e) => {
        if (document.querySelector('img:hover, video:hover')) return;
        e.preventDefault();
        if (e.deltaY > 0) {
            navigate(state, 1);
        } else if (e.deltaY < 0) {
            navigate(state, -1);
        }
    };

    mainArea.addEventListener('wheel', wheelHandler, { passive: false });

    overlay.dataset.cleanup = 'true';
    overlay.addEventListener('cleanup', () => {
        state.scope.unregister();
        mainArea.removeEventListener('wheel', wheelHandler);
        if (state.slideshowInterval) {
            clearInterval(state.slideshowInterval);
        }
        if (state.component) {
            state.component.unload();
            state.component = null;
        }
    });
}

function updateFileMeta(fileMeta, file) {
    if (!fileMeta || !file) return;
    if (file.external) {
        fileMeta.textContent = file.videoId ? 'YouTube video' : 'External media';
        return;
    }
    const fileSize = (file.stat.size / 1024).toFixed(1) + ' KB';
    const modDate = new Date(file.stat.mtime).toLocaleDateString();
    fileMeta.textContent = `${fileSize} • ${modDate}`;
}

function closeLightbox(state) {
    if (state && state.slideshowInterval) {
        clearInterval(state.slideshowInterval);
    }

    const overlay = document.getElementById('memories-lightbox-overlay');
    if (overlay) {
        overlay.dispatchEvent(new Event('cleanup'));
        overlay.remove();
    }

    if (state && state.galleryContainer && state.onFileDeleted) {
        setTimeout(() => {
            state.onFileDeleted();
        }, 100);
    }
}

function toggleSlideshow(state, slideshowBtn, intervalInput) {
    if (state.slideshowActive) {
        clearInterval(state.slideshowInterval);
        state.slideshowInterval = null;
        state.slideshowActive = false;
        slideshowBtn.textContent = '▶ Start slideshow';
        slideshowBtn.classList.remove('active');
        intervalInput.disabled = false;
    } else {
        const interval = parseInt(intervalInput.value) || 3;
        state.slideshowActive = true;
        slideshowBtn.textContent = '⏸ Stop slideshow';
        slideshowBtn.classList.add('active');
        intervalInput.disabled = true;

        state.slideshowInterval = window.setInterval(() => {
            navigate(state, 1);
        }, interval * 1000);
    }
}

function openFileInExplorer(app, state) {
    const file = state.mediaFiles[state.currentIndex];
    if (!file) return;
    if (file.external) {
        window.open(file.url, '_blank');
    } else {
        app.showInFolder(file.path);
    }
}

function toggleRandom(state, randomBtn) {
    state.randomMode = !state.randomMode;
    updateRandomButton(state, randomBtn);
}

function updateRandomButton(state, randomBtn) {
    if (state.randomMode) {
        randomBtn.classList.add('active');
        randomBtn.textContent = '🎲 Random shuffle (ON)';
    } else {
        randomBtn.classList.remove('active');
        randomBtn.textContent = '🎲 Random shuffle';
    }
}

function getRandomIndex(state) {
    let newIndex;
    do {
        newIndex = Math.floor(Math.random() * state.mediaFiles.length);
    } while (newIndex === state.currentIndex && state.mediaFiles.length > 1);
    return newIndex;
}

function navigate(state, direction) {
    if (state.randomMode) {
        state.currentIndex = getRandomIndex(state);
    } else {
        state.currentIndex = (state.currentIndex + direction + state.mediaFiles.length) % state.mediaFiles.length;
    }

    updateMedia(state, state.fileLink, state.fileMeta);
}

async function updateMedia(state, fileLink, fileMeta) {
    const container = document.getElementById('memories-lightbox-media-container');
    if (!container) return;

    state.renderToken = (state.renderToken || 0) + 1;
    const renderToken = state.renderToken;

    container.empty();
    const file = state.mediaFiles[state.currentIndex];
    if (!file) return;

    if (fileLink) {
        fileLink.textContent = file.name;
        updateFileMeta(fileMeta, file);
    }

    if (state.deleteBtn) {
        state.deleteBtn.style.display = file.external ? 'none' : '';
    }

    if (isYouTubeFile(file)) {
        const iframe = document.createElement('iframe');
        iframe.className = 'memories-lightbox-youtube-iframe';
        iframe.src = `https://www.youtube.com/embed/${file.videoId}?autoplay=1`;
        iframe.title = file.name;
        iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
        iframe.allowFullscreen = true;
        container.appendChild(iframe);
    } else if (file.external) {
        if (isDirectVideoUrl(file.url)) {
            const video = document.createElement('video');
            video.src = file.url;
            video.controls = true;
            video.autoplay = true;
            video.loop = true;
            container.appendChild(video);
        } else {
            const linkContainer = document.createElement('div');
            linkContainer.className = 'memories-lightbox-external-container';
            const icon = document.createElement('div');
            icon.className = 'memories-lightbox-audio-icon';
            icon.textContent = '🔗';
            const link = document.createElement('a');
            link.href = file.url;
            link.textContent = file.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.className = 'memories-lightbox-external-link';
            linkContainer.appendChild(icon);
            linkContainer.appendChild(link);
            container.appendChild(linkContainer);
        }
    } else {
        const resourcePath = state.app.vault.getResourcePath(file);

        if (isImage(file.name)) {
            const img = document.createElement('img');
            img.src = resourcePath;
            img.alt = file.name;

            let zoomLevel = 1;
            let panX = 0;
            let panY = 0;

            const updateTransform = () => {
                img.style.transform = `scale(${zoomLevel}) translate(${panX}px, ${panY}px)`;
                img.style.cursor = zoomLevel > 1 ? 'move' : 'zoom-in';
            };

            img.addEventListener('click', (e) => {
                e.preventDefault();
                zoomLevel = Math.min(zoomLevel + 1, 5);
                updateTransform();
            });

            img.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                zoomLevel = Math.max(1, zoomLevel - 1);
                if (zoomLevel === 1) {
                    panX = 0;
                    panY = 0;
                }
                updateTransform();
            });

            const wheelHandler = (e) => {
                if (!document.querySelector('img:hover')) return;
                e.preventDefault();

                const delta = e.deltaY < 0 ? 0.2 : -0.2;
                const newZoom = Math.max(1, Math.min(5, zoomLevel + delta));

                if (newZoom !== zoomLevel) {
                    zoomLevel = newZoom;
                    if (zoomLevel === 1) {
                        panX = 0;
                        panY = 0;
                    }
                    updateTransform();
                }
            };

            img.addEventListener('wheel', wheelHandler, { passive: false });

            img.addEventListener('mousemove', (e) => {
                if (zoomLevel > 1) {
                    const rect = container.getBoundingClientRect();
                    const mouseX = e.clientX - rect.left;
                    const mouseY = e.clientY - rect.top;

                    const displayWidth = img.offsetWidth;
                    const displayHeight = img.offsetHeight;

                    const scaledWidth = displayWidth * zoomLevel;
                    const scaledHeight = displayHeight * zoomLevel;

                    const maxPanX = Math.max(0, (scaledWidth - displayWidth) / 2);
                    const maxPanY = Math.max(0, (scaledHeight - displayHeight) / 2);

                    const centerX = rect.width / 2;
                    const centerY = rect.height / 2;

                    const normalizedX = (mouseX - centerX) / centerX;
                    const normalizedY = (mouseY - centerY) / centerY;

                    const dampingFactor = 1 / Math.sqrt(zoomLevel);

                    panX = -normalizedX * maxPanX * dampingFactor;
                    panY = -normalizedY * maxPanY * dampingFactor;

                    updateTransform();
                }
            });

            img.style.transition = 'transform 0.1s ease-out';
            container.appendChild(img);

        } else if (isVideo(file.name)) {
            const video = document.createElement('video');
            video.src = resourcePath;
            video.controls = true;
            video.autoplay = true;
            video.loop = true;
            container.appendChild(video);

        } else if (isAudio(file.name)) {
            const audioContainer = document.createElement('div');
            audioContainer.className = 'memories-lightbox-audio-container';

            const audioIcon = document.createElement('div');
            audioIcon.className = 'memories-lightbox-audio-icon';
            audioIcon.textContent = '🎵';

            const audio = document.createElement('audio');
            audio.src = resourcePath;
            audio.controls = true;
            audio.autoplay = true;

            const fileName = document.createElement('div');
            fileName.className = 'memories-lightbox-audio-filename';
            fileName.textContent = file.name;

            audioContainer.appendChild(audioIcon);
            audioContainer.appendChild(fileName);
            audioContainer.appendChild(audio);
            container.appendChild(audioContainer);

        } else if (isPdf(file.name)) {
            const pdfWrapper = document.createElement('div');
            pdfWrapper.className = 'memories-lightbox-pdf-container';
            container.appendChild(pdfWrapper);

            try {
                await MarkdownRenderer.render(
                    state.app,
                    `![[${file.path}]]`,
                    pdfWrapper,
                    file.path,
                    state.component
                );
            } catch (error) {
                if (renderToken !== state.renderToken) return;
                pdfWrapper.empty();
                const iframe = document.createElement('iframe');
                iframe.className = 'memories-lightbox-pdf-iframe';
                iframe.src = resourcePath;
                iframe.title = file.name;
                pdfWrapper.appendChild(iframe);
            }

            if (renderToken !== state.renderToken) return;

        } else if (isMarkdown(file.name)) {
            const mdWrapper = document.createElement('div');
            mdWrapper.className = 'memories-lightbox-markdown';
            container.appendChild(mdWrapper);

            try {
                const content = await state.app.vault.cachedRead(file);
                if (renderToken !== state.renderToken) return;
                await MarkdownRenderer.render(
                    state.app,
                    content,
                    mdWrapper,
                    file.path,
                    state.component
                );
            } catch (error) {
                if (renderToken !== state.renderToken) return;
                mdWrapper.empty();
                const errorDiv = document.createElement('div');
                errorDiv.className = 'memories-gallery-error';
                errorDiv.textContent = 'Unable to load markdown file';
                mdWrapper.appendChild(errorDiv);
            }

            if (renderToken !== state.renderToken) return;
        }
    }

    const thumbs = document.querySelectorAll('.memories-lightbox-thumb');
    thumbs.forEach((thumb) => {
        const thumbIndex = parseInt(thumb.dataset.index);
        if (thumbIndex === state.currentIndex) {
            thumb.classList.add('active');
            thumb.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        } else {
            thumb.classList.remove('active');
        }
    });
}

function appendThumbnailContent(thumb, app, file) {
    if (isYouTubeFile(file)) {
        const img = document.createElement('img');
        img.src = `https://i.ytimg.com/vi/${file.videoId}/hqdefault.jpg`;
        img.alt = file.name;
        thumb.appendChild(img);
        return;
    }

    if (file.external) {
        const icon = document.createElement('div');
        icon.className = 'memories-document-thumb';
        icon.textContent = '🔗';
        thumb.appendChild(icon);
        return;
    }

    const resourcePath = app.vault.getResourcePath(file);

    if (isImage(file.name)) {
        const img = document.createElement('img');
        img.src = resourcePath;
        img.alt = file.name;
        thumb.appendChild(img);
    } else if (isVideo(file.name)) {
        const video = document.createElement('video');
        video.src = resourcePath;
        video.muted = true;
        video.currentTime = 1;
        thumb.appendChild(video);
    } else if (isAudio(file.name)) {
        const audioThumb = document.createElement('div');
        audioThumb.className = 'memories-audio-thumb';
        audioThumb.textContent = '🎵';
        thumb.appendChild(audioThumb);
    } else if (isPdf(file.name)) {
        const pdfThumb = document.createElement('div');
        pdfThumb.className = 'memories-document-thumb';
        pdfThumb.textContent = '📕';
        thumb.appendChild(pdfThumb);
    } else if (isMarkdown(file.name)) {
        const mdThumb = document.createElement('div');
        mdThumb.className = 'memories-document-thumb';
        mdThumb.textContent = '📝';
        thumb.appendChild(mdThumb);
    }
}

function isImage(filename) {
    const ext = filename.split('.').pop().toLowerCase();
    return ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'svg', 'webp', 'tiff', 'tif', 'avif', 'heic', 'heif', 'ico'].includes(ext);
}

function isVideo(filename) {
    const ext = filename.split('.').pop().toLowerCase();
    return ['mp4', 'webm', 'ogv', 'mov', 'avi', 'mkv', 'flv', 'wmv', '3gp', 'm4v', 'mpg', 'mpeg', 'm2v', 'asf'].includes(ext);
}

function isAudio(filename) {
    const ext = filename.split('.').pop().toLowerCase();
    return ['mp3', 'wav', 'flac', 'ogg', 'aac', 'm4a', 'wma', 'opus', 'aiff', 'au'].includes(ext);
}

function isPdf(filename) {
    const ext = filename.split('.').pop().toLowerCase();
    return ext === 'pdf';
}

function isMarkdown(filename) {
    const ext = filename.split('.').pop().toLowerCase();
    return ['md', 'markdown'].includes(ext);
}

function isYouTubeFile(file) {
    return !!(file && file.external && file.videoId);
}

function isDirectVideoUrl(url) {
    if (!url) return false;
    try {
        return isVideo(new URL(url).pathname);
    } catch (error) {
        return false;
    }
}

module.exports = MediaGalleryPlugin;
