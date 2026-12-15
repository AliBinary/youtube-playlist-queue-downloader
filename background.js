if (typeof browser === 'undefined' && typeof chrome !== 'undefined') {
    globalThis.browser = chrome;
}

const SERVER_URL = 'http://127.0.0.1:8000';

const DEFAULT_QUALITIES = [
    { value: '1080', label: '1080p (Full HD)' },
    { value: '720', label: '720p (HD)' },
    { value: '480', label: '480p' },
    { value: '360', label: '360p' },
    { value: 'audio', label: 'فقط صدا (M4A/MP3)' },
];

let state = {
    lastUrl: '',
    extractedPlaylist: null,
    extractedChannel: null,
    isExtracting: false,
    allowPlaylist: false,
    queue: [],
    isDownloading: false,
    isPaused: false,
    isCancelling: false,
    statusText: 'آماده به کار',
    statusError: false,
    selectedQuality: '720',
    maxConcurrent: 2,
    activeProgress: {},
};

let extractRequestId = 0;
let queueLoopToken = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function analyzeYoutubeUrl(rawUrl) {
    const result = {
        isValid: false,
        type: 'invalid', // 'single_only' | 'both' | 'playlist_only' | 'channel' | 'invalid'
        videoId: null,
        listId: null,
        singleUrl: null,
        playlistUrl: null,
        channelUrl: null,
    };
    if (!rawUrl || typeof rawUrl !== 'string') return result;

    let normalized = rawUrl.trim();
    if (!normalized) return result;
    if (!/^https?:\/\//i.test(normalized)) {
        normalized = 'https://' + normalized;
    }

    try {
        const u = new URL(normalized);
        const host = u.hostname.replace(/^www\./i, '').toLowerCase();
        const isYtDomain =
            host === 'youtu.be' ||
            host === 'youtube.com' ||
            host.endsWith('.youtube.com') ||
            host === 'youtube-nocookie.com' ||
            host.endsWith('.youtube-nocookie.com');

        if (!isYtDomain) return result;

        let rawVid = null;
        const rawList = u.searchParams.get('list');
        const pathParts = u.pathname.split('/').filter(Boolean);

        if (host === 'youtu.be') {
            if (
                pathParts[0] &&
                !['playlist', 'watch', 'embed', 'videoseries'].includes(
                    pathParts[0].toLowerCase(),
                )
            ) {
                rawVid = pathParts[0];
            } else if (u.searchParams.get('v')) {
                rawVid = u.searchParams.get('v');
            }
        } else {
            if (u.searchParams.get('v')) {
                rawVid = u.searchParams.get('v');
            } else if (
                pathParts.length >= 2 &&
                ['shorts', 'live', 'embed', 'v', 'e', 'watch'].includes(
                    pathParts[0].toLowerCase(),
                )
            ) {
                if (
                    !['videoseries', 'playlist'].includes(
                        pathParts[1].toLowerCase(),
                    )
                ) {
                    rawVid = pathParts[1];
                }
            }
        }

        const videoId = rawVid && rawVid.trim() ? rawVid.trim() : null;
        const listId = rawList && rawList.trim() ? rawList.trim() : null;

        if (videoId && listId) {
            result.type = 'both';
        } else if (videoId) {
            result.type = 'single_only';
        } else if (listId) {
            result.type = 'playlist_only';
        } else if (host !== 'youtu.be' && pathParts.length > 0) {
            const first = pathParts[0];
            const firstLower = first.toLowerCase();
            let channelBase = null;
            if (first.startsWith('@') && first.length > 1) {
                channelBase = first;
            } else if (
                ['channel', 'c', 'user'].includes(firstLower) &&
                pathParts.length >= 2
            ) {
                channelBase = `${first}/${pathParts[1]}`;
            }
            if (channelBase) {
                result.type = 'channel';
                result.isValid = true;
                result.channelUrl = `https://www.youtube.com/${channelBase}/playlists`;
                return result;
            }
            return result;
        } else {
            return result;
        }

        result.isValid = true;
        result.videoId = videoId;
        result.listId = listId;
        result.singleUrl = videoId
            ? `https://www.youtube.com/watch?v=${videoId}`
            : null;

        if (listId) {
            const upperList = listId.toUpperCase();
            if (
                (upperList.startsWith('RD') ||
                    upperList.startsWith('UL') ||
                    upperList.startsWith('PU') ||
                    upperList.startsWith('LL') ||
                    upperList.startsWith('FL')) &&
                videoId
            ) {
                result.playlistUrl = `https://www.youtube.com/watch?v=${videoId}&list=${listId}`;
            } else {
                result.playlistUrl = `https://www.youtube.com/playlist?list=${listId}`;
            }
        }
        return result;
    } catch (e) {
        return result;
    }
}

function getStorageState() {
    return new Promise((resolve) => {
        try {
            const res = browser.storage.local.get('downloaderState', (data) => {
                resolve(data || {});
            });
            if (res && typeof res.then === 'function') {
                res.then(resolve).catch(() => resolve({}));
            }
        } catch (e) {
            resolve({});
        }
    });
}

const initPromise = getStorageState().then((res) => {
    if (res && res.downloaderState) {
        state = { ...state, ...res.downloaderState };
        state.isExtracting = false;
        state.isCancelling = false;
        state.statusError = false;
        state.activeProgress = {};
        if (
            typeof state.maxConcurrent !== 'number' ||
            state.maxConcurrent < 1 ||
            state.maxConcurrent > 10
        ) {
            state.maxConcurrent = 2;
        }
        if (typeof state.allowPlaylist !== 'boolean') {
            state.allowPlaylist = false;
        }
        if (
            state.extractedPlaylist &&
            (!state.extractedPlaylist.qualities ||
                state.extractedPlaylist.qualities.length === 0)
        ) {
            state.extractedPlaylist.qualities = DEFAULT_QUALITIES;
        }
        if (state.isDownloading) {
            state.isDownloading = false;
            state.isPaused = true;
            state.currentProgress = null;
            state.queue.forEach((item) => {
                if (
                    ['downloading', 'checking', 'merging'].includes(item.status)
                ) {
                    item.status = 'waiting';
                    item.statusLabel = 'متوقف شده (آماده ادامه)';
                }
            });
            state.statusText =
                'مرورگر بسته شده بود. برای ادامه، دکمه «ادامه دانلود صف» را بزنید.';
            saveState();
        }
    }
});

function saveState(broadcast = true) {
    try {
        browser.storage.local.set({ downloaderState: state });
    } catch (e) {}
    if (broadcast) {
        try {
            const p = browser.runtime.sendMessage(
                {
                    action: 'STATE_UPDATED',
                    state,
                },
                () => {
                    if (browser.runtime && browser.runtime.lastError) {
                        // Ignore when popup is closed
                    }
                },
            );
            if (p && typeof p.catch === 'function') {
                p.catch(() => {});
            }
        } catch (e) {}
    }
}

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    initPromise.then(() => {
        if (message.action === 'GET_STATE') {
            sendResponse(state);
        } else if (message.action === 'SET_ALLOW_PLAYLIST') {
            state.allowPlaylist = Boolean(message.allowPlaylist);
            if (typeof message.url === 'string' && message.url.trim()) {
                state.lastUrl = message.url.trim();
            }
            if (message.statusText) {
                state.statusText = message.statusText;
                state.statusError = Boolean(message.statusError);
            }
            saveState();
            sendResponse(state);
        } else if (message.action === 'EXTRACT_PLAYLIST') {
            extractUrl(message.url, Boolean(message.allowPlaylist));
            sendResponse(state);
        } else if (message.action === 'SET_SELECTED_QUALITY') {
            state.selectedQuality = message.quality;
            saveState();
            sendResponse(state);
        } else if (message.action === 'SET_MAX_CONCURRENT') {
            const val = parseInt(message.maxConcurrent, 10);
            state.maxConcurrent =
                Number.isFinite(val) && val >= 1 && val <= 10 ? val : 2;
            saveState();
            sendResponse(state);
        } else if (message.action === 'TOGGLE_VIDEO_SELECT') {
            if (state.extractedPlaylist) {
                const vid = state.extractedPlaylist.videos.find(
                    (v) => v.index === message.index,
                );
                if (vid) vid.selected = message.selected;
                saveState();
            }
            sendResponse(state);
        } else if (message.action === 'SELECT_ALL_EXTRACTED') {
            if (state.extractedPlaylist) {
                state.extractedPlaylist.videos.forEach(
                    (v) => (v.selected = message.selectAll),
                );
                saveState();
            }
            sendResponse(state);
        } else if (message.action === 'UPDATE_EXTRACTED_PLAYLIST_TITLE') {
            if (state.extractedPlaylist) {
                state.extractedPlaylist.title = message.title;
                saveState(false);
            }
            sendResponse(state);
        } else if (message.action === 'UPDATE_EXTRACTED_VIDEO_TITLE') {
            if (state.extractedPlaylist) {
                const vid = state.extractedPlaylist.videos.find(
                    (v) => v.index === message.index,
                );
                if (vid) {
                    vid.title = message.title;
                    saveState(false);
                }
            }
            sendResponse(state);
        } else if (message.action === 'ENQUEUE_SELECTED') {
            enqueueSelectedVideos(message.quality);
            sendResponse(state);
        } else if (message.action === 'TOGGLE_CHANNEL_PLAYLIST_SELECT') {
            if (state.extractedChannel) {
                const pl = state.extractedChannel.playlists.find(
                    (p) => p.index === message.index,
                );
                if (pl) pl.selected = message.selected;
                saveState();
            }
            sendResponse(state);
        } else if (message.action === 'SELECT_ALL_CHANNEL_PLAYLISTS') {
            if (state.extractedChannel) {
                state.extractedChannel.playlists.forEach(
                    (p) => (p.selected = message.selectAll),
                );
                saveState();
            }
            sendResponse(state);
        } else if (message.action === 'UPDATE_EXTRACTED_CHANNEL_TITLE') {
            if (state.extractedChannel) {
                state.extractedChannel.title = message.title;
                saveState(false);
            }
            sendResponse(state);
        } else if (message.action === 'UPDATE_CHANNEL_PLAYLIST_TITLE') {
            if (state.extractedChannel) {
                const pl = state.extractedChannel.playlists.find(
                    (p) => p.index === message.index,
                );
                if (pl) {
                    pl.title = message.title;
                    saveState(false);
                }
            }
            sendResponse(state);
        } else if (message.action === 'ENQUEUE_CHANNEL_PLAYLISTS') {
            enqueueChannelPlaylists(message.quality);
            sendResponse(state);
        } else if (message.action === 'PAUSE_QUEUE') {
            pauseQueue();
            sendResponse(state);
        } else if (message.action === 'RESUME_QUEUE') {
            resumeQueue();
            sendResponse(state);
        } else if (message.action === 'CANCEL_CURRENT') {
            cancelCurrentDownload(message.item_id || null);
            sendResponse(state);
        } else if (message.action === 'RETRY_ITEM') {
            retryQueueItem(message.item_id);
            sendResponse(state);
        } else if (message.action === 'RETRY_ALL_FAILED') {
            retryAllFailed();
            sendResponse(state);
        } else if (message.action === 'REMOVE_QUEUE_ITEM') {
            removeQueueItem(message.item_id);
            sendResponse(state);
        } else if (message.action === 'MOVE_QUEUE_ITEM') {
            moveQueueItem(message.item_id, message.direction);
            sendResponse(state);
        } else if (message.action === 'CLEAR_FINISHED') {
            state.queue = state.queue.filter((item) =>
                ['waiting', 'downloading', 'checking', 'merging'].includes(
                    item.status,
                ),
            );
            if (state.queue.length === 0) {
                state.isPaused = false;
            }
            if (!state.isDownloading) {
                state.statusError = false;
                state.statusText = 'موارد تکمیل و لغو شده از لیست پاک شدند.';
            }
            saveState();
            sendResponse(state);
        } else if (message.action === 'CLEAR_ALL_QUEUE') {
            clearAllQueue();
            sendResponse(state);
        }
    });
    return true;
});

async function clearAllQueue() {
    queueLoopToken++;
    const wasDownloading = state.isDownloading;
    const itemsToClean = state.queue.filter(
        (i) => !['done', 'skipped'].includes(i.status),
    );
    state.queue = [];
    state.isDownloading = false;
    state.isPaused = false;
    state.isCancelling = false;
    state.activeProgress = {};
    state.statusError = false;
    state.statusText = 'کل صف دانلود پاک و صفر شد.';
    saveState();

    if (wasDownloading) {
        try {
            await fetch(`${SERVER_URL}/control`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'cancel' }),
            });
        } catch (e) {}
    }

    for (const item of itemsToClean) {
        try {
            await fetch(`${SERVER_URL}/cleanup_item`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(item),
            });
        } catch (e) {}
    }
}

function retryQueueItem(itemId) {
    const item = state.queue.find((i) => i.item_id === itemId);
    if (item && ['error', 'cancelled'].includes(item.status)) {
        item.status = 'waiting';
        item.statusLabel = 'در صف انتظار';
        item.errorDetail = null;
        state.isPaused = false;
        state.statusError = false;
        saveState();
        if (!state.isDownloading) {
            processQueueLoop();
        }
    }
}

function retryAllFailed() {
    let count = 0;
    state.queue.forEach((item) => {
        if (['error', 'cancelled'].includes(item.status)) {
            item.status = 'waiting';
            item.statusLabel = 'در صف انتظار';
            item.errorDetail = null;
            count++;
        }
    });
    if (count > 0) {
        state.isPaused = false;
        state.statusError = false;
        state.statusText = `${count} ویدیوی خطاخورده مجدداً در صف قرار گرفتند.`;
        saveState();
        if (!state.isDownloading) {
            processQueueLoop();
        }
    }
}

async function pauseQueue() {
    state.isPaused = true;
    state.statusError = false;
    state.statusText = 'در حال توقف موقت دانلود...';
    saveState();
    try {
        await fetch(`${SERVER_URL}/control`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'pause' }),
        });
    } catch (e) {}
}

function resumeQueue() {
    state.isPaused = false;
    state.statusError = false;
    state.statusText = 'ادامه دانلود صف...';
    saveState();
    if (!state.isDownloading) {
        processQueueLoop();
    }
}

async function enqueueChannelPlaylists(quality) {
    if (!state.extractedChannel) return;
    const selectedPlaylists = state.extractedChannel.playlists.filter(
        (p) => p.selected,
    );
    if (selectedPlaylists.length === 0) {
        state.statusError = true;
        state.statusText = 'لطفاً حداقل یک پلی‌لیست را انتخاب کنید!';
        saveState();
        return;
    }

    const channelTitle =
        (state.extractedChannel.title || '').trim() || 'YouTube_Channel';
    const chosenQuality = quality || state.selectedQuality || '720';

    state.extractedChannel = null;
    state.isPaused = false;
    state.isExtracting = true;
    state.statusError = false;
    saveState();

    let totalAdded = 0;
    let totalHidden = 0;
    let failedPlaylists = 0;

    for (let i = 0; i < selectedPlaylists.length; i++) {
        const pl = selectedPlaylists[i];
        const plTitle = (pl.title || '').trim() || `Playlist ${pl.index}`;
        state.statusText = `در حال استخراج پلی‌لیست ${i + 1} از ${selectedPlaylists.length}: ${plTitle}`;
        saveState();

        try {
            const response = await fetch(`${SERVER_URL}/extract`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    url: pl.url,
                    allow_playlist: true,
                    skip_sample_quality: true,
                }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.videos || data.videos.length === 0) {
                failedPlaylists++;
                continue;
            }

            if (data.hidden_count) {
                totalHidden += Number(data.hidden_count) || 0;
            }

            let addedHere = 0;
            data.videos.forEach((v) => {
                const finalVideoTitle =
                    (v.title || '').trim() || `Video ${v.index}`;
                const existingItem = state.queue.find(
                    (q) =>
                        q.url === v.url &&
                        q.playlist_title === plTitle &&
                        (q.channel_title || '') === channelTitle &&
                        q.quality === chosenQuality,
                );
                if (
                    existingItem &&
                    ['error', 'cancelled'].includes(existingItem.status)
                ) {
                    existingItem.title = finalVideoTitle;
                    existingItem.status = 'waiting';
                    existingItem.statusLabel = 'در صف انتظار';
                    existingItem.errorDetail = null;
                    addedHere++;
                } else if (!existingItem) {
                    state.queue.push({
                        item_id: `${Date.now()}_${pl.index}_${v.index}_${Math.random().toString(36).slice(2, 7)}`,
                        index: v.index,
                        title: finalVideoTitle,
                        url: v.url,
                        duration: v.duration,
                        is_single: Boolean(v.is_single),
                        channel_title: channelTitle,
                        playlist_title: plTitle,
                        quality: chosenQuality,
                        status: 'waiting',
                        statusLabel: 'در صف انتظار',
                    });
                    addedHere++;
                }
            });

            totalAdded += addedHere;
            saveState();

            if (addedHere > 0 && !state.isDownloading && !state.isPaused) {
                processQueueLoop();
            }
        } catch (e) {
            failedPlaylists++;
        }
    }

    state.isExtracting = false;
    state.statusError = totalAdded === 0 && failedPlaylists > 0;
    const hiddenNote =
        totalHidden > 0 ? ` • ${totalHidden} ویدیو مخفی/غیرقابل دسترس` : '';
    const failNote =
        failedPlaylists > 0 ? ` (${failedPlaylists} پلی‌لیست خالی یا خطاخورده)` : '';
    state.statusText =
        totalAdded > 0
            ? `${totalAdded} ویدیو از ${selectedPlaylists.length - failedPlaylists} پلی‌لیست به صف اضافه شد${hiddenNote}${failNote}.`
            : `ویدیوی جدیدی به صف اضافه نشد${failNote}.`;
    saveState();
}

async function cancelCurrentDownload(itemId = null) {
    state.statusError = false;
    if (itemId) {
        const item = state.queue.find((i) => i.item_id === itemId);
        if (item) {
            item.isCancelling = true;
        }
        if (state.activeProgress && state.activeProgress[itemId]) {
            state.activeProgress[itemId].isCancelling = true;
            state.activeProgress[itemId].message =
                'در حال لغو و پاک‌سازی فایل موقت...';
        }
        state.statusText = 'در حال لغو ویدیوی انتخابی و پاک‌سازی فایل موقت...';
        saveState();
        try {
            await fetch(`${SERVER_URL}/control`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'cancel', item_id: itemId }),
            });
        } catch (e) {}
    } else {
        state.isCancelling = true;
        state.queue.forEach((item) => {
            if (['checking', 'downloading', 'merging'].includes(item.status)) {
                item.isCancelling = true;
            }
        });
        if (state.activeProgress) {
            Object.values(state.activeProgress).forEach((p) => {
                p.isCancelling = true;
                p.message = 'در حال لغو و پاک‌سازی فایل موقت...';
            });
        }
        state.statusText = 'در حال لغو دانلودهای فعلی و پاک‌سازی فایل موقت...';
        saveState();
        try {
            await fetch(`${SERVER_URL}/control`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'cancel' }),
            });
        } catch (e) {}
    }
}

async function removeQueueItem(itemId) {
    const idx = state.queue.findIndex((i) => i.item_id === itemId);
    if (idx === -1) return;

    const item = state.queue[idx];
    if (['checking', 'downloading', 'merging'].includes(item.status)) {
        item.removedByUser = true;
        await cancelCurrentDownload(itemId);
    } else {
        state.queue.splice(idx, 1);
        saveState();
        if (!['done', 'skipped'].includes(item.status)) {
            try {
                await fetch(`${SERVER_URL}/cleanup_item`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(item),
                });
            } catch (e) {}
        }
    }
}

function moveQueueItem(itemId, direction) {
    const idx = state.queue.findIndex((i) => i.item_id === itemId);
    if (idx === -1 || state.queue[idx].status !== 'waiting') return;

    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= state.queue.length) return;
    if (
        ['checking', 'downloading', 'merging'].includes(
            state.queue[targetIdx].status,
        )
    )
        return;

    const temp = state.queue[idx];
    state.queue[idx] = state.queue[targetIdx];
    state.queue[targetIdx] = temp;
    saveState();
}

async function extractUrl(url, allowPlaylist) {
    const parsed = analyzeYoutubeUrl(url);

    if (!parsed.isValid) {
        state.statusError = true;
        state.statusText =
            'لینک واردشده معتبر نیست! لطفاً یک لینک صحیح یوتیوب وارد کنید.';
        saveState();
        return;
    }

    state.lastUrl = url.trim();

    if (parsed.type === 'single_only' && allowPlaylist) {
        state.allowPlaylist = false;
        state.statusError = true;
        state.statusText =
            'این لینک فقط مربوط به یک تک‌فیلم است و پلی‌لیستی ندارد! تیک پلی‌لیست خاموش ماند.';
        saveState();
        return;
    }

    if (parsed.type === 'playlist_only' && !allowPlaylist) {
        state.allowPlaylist = true;
        state.statusError = true;
        state.statusText =
            'این لینک مربوط به صفحه کلی پلی‌لیست است و تک‌فیلمی در آن مشخص نشده! تیک پلی‌لیست روشن ماند.';
        saveState();
        return;
    }

    state.allowPlaylist = Boolean(allowPlaylist);
    const currentReqId = ++extractRequestId;
    state.isExtracting = true;
    state.statusError = false;
    state.extractedPlaylist = null;
    state.extractedChannel = null;

    const isChannel = parsed.type === 'channel';
    const effectiveUrl = isChannel
        ? parsed.channelUrl
        : parsed.type === 'both'
          ? state.allowPlaylist
              ? parsed.playlistUrl
              : parsed.singleUrl
          : url;

    state.statusText = isChannel
        ? 'در حال استخراج لیست پلی‌لیست‌های کانال از یوتیوب...'
        : state.allowPlaylist
          ? 'در حال استخراج پلی‌لیست و کیفیت‌های موجود از یوتیوب...'
          : 'در حال استخراج اطلاعات تک‌فیلم و کیفیت‌های واقعی...';
    saveState();

    try {
        const response = await fetch(`${SERVER_URL}/extract`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                url: effectiveUrl,
                allow_playlist: state.allowPlaylist,
            }),
        });
        const data = await response.json().catch(() => ({}));

        if (currentReqId !== extractRequestId) return;

        if (data.is_channel && data.playlists && data.playlists.length > 0) {
            const qualities =
                data.qualities && data.qualities.length > 0
                    ? data.qualities
                    : DEFAULT_QUALITIES;
            const has720 = qualities.some((q) => q.value === '720');
            state.selectedQuality = has720
                ? '720'
                : qualities[0]?.value || '720';

            state.extractedChannel = {
                extract_id: `${Date.now()}`,
                url: url,
                resolved_url: data.resolved_url || effectiveUrl,
                title: data.channel_title || 'YouTube_Channel',
                qualities: qualities,
                playlists: data.playlists.map((p) => ({
                    ...p,
                    selected: true,
                })),
            };
            state.statusError = false;
            state.statusText = `کانال «${data.channel_title}» (${data.playlists.length} پلی‌لیست) آماده انتخاب است.`;
            state.isExtracting = false;
            saveState();
            return;
        }

        if (!response.ok || !data.videos || data.videos.length === 0) {
            if (typeof data.force_allow_playlist === 'boolean') {
                state.allowPlaylist = data.force_allow_playlist;
            }
            state.statusError = true;
            state.statusText = data.error || 'ویدیویی در این لینک پیدا نشد!';
            state.isExtracting = false;
            saveState();
            return;
        }

        const qualities =
            data.qualities && data.qualities.length > 0
                ? data.qualities
                : DEFAULT_QUALITIES;
        const has720 = qualities.some((q) => q.value === '720');
        state.selectedQuality = has720 ? '720' : qualities[0]?.value || '720';

        state.extractedPlaylist = {
            extract_id: `${Date.now()}`,
            url: url,
            resolved_url: data.resolved_url || effectiveUrl,
            url_type: parsed.type,
            is_playlist: Boolean(data.is_playlist),
            title: data.playlist_title || 'Single_Videos',
            qualities: qualities,
            hidden_count: Number(data.hidden_count) || 0,
            videos: data.videos.map((v) => ({
                ...v,
                selected: true,
            })),
        };

        state.statusError = false;
        if (data.is_playlist) {
            const hiddenNote =
                data.hidden_count > 0
                    ? ` (${data.hidden_count} ویدیو مخفی/غیرقابل دسترس)`
                    : '';
            state.statusText = `پلی‌لیست «${data.playlist_title}» (${data.videos.length} ویدیو${hiddenNote}) آماده انتخاب است.`;
        } else {
            state.statusText = `تک‌فیلم استخراج شد (${qualities.length} کیفیت موجود). می‌توانید نام فایل را تغییر دهید.`;
        }
    } catch (err) {
        if (currentReqId !== extractRequestId) return;
        state.statusError = true;
        state.statusText =
            'خطا: سرور پایتون روشن نیست یا به نسخه جدید آپدیت نشده است!';
    }

    state.isExtracting = false;
    saveState();
}

function enqueueSelectedVideos(quality) {
    if (!state.extractedPlaylist) return;
    const selectedVideos = state.extractedPlaylist.videos.filter(
        (v) => v.selected,
    );
    if (selectedVideos.length === 0) {
        state.statusError = true;
        state.statusText = 'لطفاً حداقل یک ویدیو را تیک بزنید!';
        saveState();
        return;
    }

    const rawFolderTitle = (state.extractedPlaylist.title || '').trim();
    const playlistTitle =
        rawFolderTitle ||
        (state.extractedPlaylist.is_playlist
            ? 'YouTube_Playlist'
            : 'Single_Videos');
    const chosenQuality = quality || state.selectedQuality || '720';
    let addedCount = 0;

    selectedVideos.forEach((v) => {
        const finalVideoTitle = (v.title || '').trim() || `Video ${v.index}`;
        const existingItem = state.queue.find(
            (q) =>
                q.url === v.url &&
                q.playlist_title === playlistTitle &&
                q.quality === chosenQuality,
        );
        if (
            existingItem &&
            ['error', 'cancelled'].includes(existingItem.status)
        ) {
            existingItem.title = finalVideoTitle;
            existingItem.status = 'waiting';
            existingItem.statusLabel = 'در صف انتظار';
            existingItem.errorDetail = null;
            addedCount++;
        } else if (!existingItem) {
            state.queue.push({
                item_id: `${Date.now()}_${v.index}_${Math.random().toString(36).slice(2, 7)}`,
                index: v.index,
                title: finalVideoTitle,
                url: v.url,
                duration: v.duration,
                is_single: Boolean(v.is_single),
                playlist_title: playlistTitle,
                quality: chosenQuality,
                status: 'waiting',
                statusLabel: 'در صف انتظار',
            });
            addedCount++;
        }
    });

    state.extractedPlaylist = null;
    state.isPaused = false;
    state.statusError = false;
    state.statusText =
        addedCount > 0
            ? `${addedCount} مورد به صف دانلود اضافه شد.`
            : 'موارد انتخابی با همین کیفیت از قبل در صف وجود داشتند.';
    saveState();

    if (!state.isDownloading) {
        processQueueLoop();
    }
}

async function enqueueChannelPlaylists(quality) {
    if (!state.extractedChannel) return;
    const selectedPlaylists = state.extractedChannel.playlists.filter(
        (p) => p.selected,
    );
    if (selectedPlaylists.length === 0) {
        state.statusError = true;
        state.statusText = 'لطفاً حداقل یک پلی‌لیست را انتخاب کنید!';
        saveState();
        return;
    }

    const channelTitle =
        (state.extractedChannel.title || '').trim() || 'YouTube_Channel';
    const chosenQuality = quality || state.selectedQuality || '720';

    state.extractedChannel = null;
    state.isPaused = false;
    state.isExtracting = true;
    state.statusError = false;
    saveState();

    let totalAdded = 0;
    let totalHidden = 0;
    let failedPlaylists = 0;

    for (let i = 0; i < selectedPlaylists.length; i++) {
        const pl = selectedPlaylists[i];
        const plTitle = (pl.title || '').trim() || `Playlist ${pl.index}`;
        state.statusText = `در حال استخراج پلی‌لیست ${i + 1} از ${selectedPlaylists.length}: ${plTitle}`;
        saveState();

        try {
            const response = await fetch(`${SERVER_URL}/extract`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    url: pl.url,
                    allow_playlist: true,
                    skip_sample_quality: true,
                }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.videos || data.videos.length === 0) {
                failedPlaylists++;
                continue;
            }

            if (data.hidden_count) {
                totalHidden += Number(data.hidden_count) || 0;
            }

            let addedHere = 0;
            data.videos.forEach((v) => {
                const finalVideoTitle =
                    (v.title || '').trim() || `Video ${v.index}`;
                const existingItem = state.queue.find(
                    (q) =>
                        q.url === v.url &&
                        q.playlist_title === plTitle &&
                        (q.channel_title || '') === channelTitle &&
                        q.quality === chosenQuality,
                );
                if (
                    existingItem &&
                    ['error', 'cancelled'].includes(existingItem.status)
                ) {
                    existingItem.title = finalVideoTitle;
                    existingItem.status = 'waiting';
                    existingItem.statusLabel = 'در صف انتظار';
                    existingItem.errorDetail = null;
                    addedHere++;
                } else if (!existingItem) {
                    state.queue.push({
                        item_id: `${Date.now()}_${pl.index}_${v.index}_${Math.random().toString(36).slice(2, 7)}`,
                        index: v.index,
                        title: finalVideoTitle,
                        url: v.url,
                        duration: v.duration,
                        is_single: Boolean(v.is_single),
                        channel_title: channelTitle,
                        playlist_title: plTitle,
                        quality: chosenQuality,
                        status: 'waiting',
                        statusLabel: 'در صف انتظار',
                    });
                    addedHere++;
                }
            });

            totalAdded += addedHere;
            saveState();

            if (addedHere > 0 && !state.isDownloading && !state.isPaused) {
                processQueueLoop();
            }
        } catch (e) {
            failedPlaylists++;
        }
    }

    state.isExtracting = false;
    state.statusError = totalAdded === 0 && failedPlaylists > 0;
    const hiddenNote =
        totalHidden > 0 ? ` • ${totalHidden} ویدیو مخفی/غیرقابل دسترس` : '';
    const failNote =
        failedPlaylists > 0 ? ` (${failedPlaylists} پلی‌لیست خالی یا خطاخورده)` : '';
    state.statusText =
        totalAdded > 0
            ? `${totalAdded} ویدیو از ${selectedPlaylists.length - failedPlaylists} پلی‌لیست به صف اضافه شد${hiddenNote}${failNote}.`
            : `ویدیوی جدیدی به صف اضافه نشد${failNote}.`;
    saveState();
}

async function startItemOnServer(item, myToken) {
    const prefixTitle = item.is_single
        ? item.title
        : `${item.index}. ${item.title}`;
    item.status = 'checking';
    item.statusLabel = 'بررسی فایل...';
    item.isCancelling = false;
    state.activeProgress[item.item_id] = {
        item_id: item.item_id,
        title: prefixTitle,
        playlist: item.playlist_title,
        percent: item.lastPercent || 0,
        downloaded: '0 B',
        total: '...',
        speed: '0 B/s',
        eta: '--:--',
        message: 'در حال آماده‌سازی...',
        isCancelling: false,
    };
    saveState();

    let startRes = null;
    let alreadyActiveOnServer = false;

    for (let attempt = 0; attempt < 3; attempt++) {
        if (
            myToken !== queueLoopToken ||
            state.isPaused ||
            item.removedByUser
        ) {
            break;
        }
        startRes = await fetch(`${SERVER_URL}/start_download`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(item),
        });
        if (startRes.status === 409) {
            const errBody = await startRes.json().catch(() => ({}));
            if (errBody.active_item_id === item.item_id) {
                alreadyActiveOnServer = true;
                break;
            }
            await sleep(800);
        } else {
            break;
        }
    }

    if (myToken !== queueLoopToken) return false;

    if (item.removedByUser) {
        delete state.activeProgress[item.item_id];
        state.queue = state.queue.filter((q) => q.item_id !== item.item_id);
        saveState();
        return false;
    }

    if ((!startRes || !startRes.ok) && !alreadyActiveOnServer) {
        delete state.activeProgress[item.item_id];
        if (state.isPaused) {
            item.status = 'waiting';
            item.statusLabel = 'متوقف شده';
        } else {
            item.status = 'error';
            item.statusLabel = 'خطای سرور ✗';
        }
        saveState();
        return false;
    }

    return true;
}

async function processQueueLoop() {
    if (state.isDownloading) return;
    const myToken = ++queueLoopToken;
    state.isDownloading = true;
    state.isCancelling = false;
    state.statusError = false;
    if (!state.activeProgress || typeof state.activeProgress !== 'object') {
        state.activeProgress = {};
    }
    let connectionLost = false;
    const mismatchCounts = {};
    const ACTIVE_STATUSES = ['checking', 'downloading', 'merging'];
    saveState();

    while (myToken === queueLoopToken) {
        if (state.queue.length === 0) break;

        if (!state.isPaused) {
            const limit = Math.max(
                1,
                Math.min(10, Number(state.maxConcurrent) || 2),
            );
            let activeCount = state.queue.filter((i) =>
                ACTIVE_STATUSES.includes(i.status),
            ).length;

            while (activeCount < limit && !state.isPaused) {
                const nextItem = state.queue.find(
                    (item) => item.status === 'waiting',
                );
                if (!nextItem) break;
                activeCount++;
                try {
                    await startItemOnServer(nextItem, myToken);
                } catch (e) {
                    if (myToken !== queueLoopToken) return;
                    delete state.activeProgress[nextItem.item_id];
                    if (nextItem.removedByUser) {
                        state.queue = state.queue.filter(
                            (q) => q.item_id !== nextItem.item_id,
                        );
                    } else {
                        nextItem.status = 'error';
                        nextItem.statusLabel = 'قطع ارتباط ✗';
                        connectionLost = true;
                    }
                    saveState();
                    break;
                }
                if (myToken !== queueLoopToken) return;
            }
        }

        if (connectionLost || myToken !== queueLoopToken) break;

        const activeItems = state.queue.filter((i) =>
            ACTIVE_STATUSES.includes(i.status),
        );
        if (activeItems.length === 0) {
            if (
                state.isPaused ||
                !state.queue.some((i) => i.status === 'waiting')
            ) {
                break;
            }
            continue;
        }

        if (activeItems.length === 1) {
            const single = activeItems[0];
            const prefixTitle = single.is_single
                ? single.title
                : `${single.index}. ${single.title}`;
            state.statusText = `در حال دانلود: ${prefixTitle}`;
        } else {
            state.statusText = `در حال دانلود همزمان (${activeItems.length} ویدیو)...`;
        }
        state.statusError = false;
        saveState();

        await sleep(800);
        if (myToken !== queueLoopToken || state.queue.length === 0) {
            break;
        }

        try {
            const progRes = await fetch(`${SERVER_URL}/progress`);
            const progData = await progRes.json();
            const jobsMap = progData.jobs || {};

            for (const item of activeItems) {
                const prog = jobsMap[item.item_id];
                if (!prog) {
                    mismatchCounts[item.item_id] =
                        (mismatchCounts[item.item_id] || 0) + 1;
                    if (mismatchCounts[item.item_id] > 5) {
                        delete state.activeProgress[item.item_id];
                        if (item.removedByUser) {
                            state.queue = state.queue.filter(
                                (q) => q.item_id !== item.item_id,
                            );
                        } else {
                            item.status = 'error';
                            item.statusLabel = 'ریست سرور ✗';
                        }
                    }
                    continue;
                }
                mismatchCounts[item.item_id] = 0;

                const prefixTitle = item.is_single
                    ? item.title
                    : `${item.index}. ${item.title}`;

                state.activeProgress[item.item_id] = {
                    item_id: item.item_id,
                    title: prefixTitle,
                    playlist: item.playlist_title,
                    percent: prog.percent || 0,
                    downloaded: prog.downloaded || '0 B',
                    total: prog.total || '...',
                    speed: prog.speed || '0 B/s',
                    eta: prog.eta || '--:--',
                    message: prog.message || '',
                    isCancelling: Boolean(item.isCancelling),
                };

                if (prog.status === 'downloading') {
                    item.status = 'downloading';
                    item.lastPercent = prog.percent;
                    item.statusLabel = `${prog.percent}%`;
                } else if (prog.status === 'merging') {
                    item.status = 'merging';
                    item.statusLabel = 'نهایی‌سازی...';
                }

                if (!prog.active) {
                    delete state.activeProgress[item.item_id];
                    delete mismatchCounts[item.item_id];
                    item.isCancelling = false;

                    if (item.removedByUser) {
                        state.queue = state.queue.filter(
                            (q) => q.item_id !== item.item_id,
                        );
                    } else if (prog.status === 'completed') {
                        item.status = 'done';
                        item.statusLabel = 'تکمیل شد ✓';
                    } else if (prog.status === 'skipped') {
                        item.status = 'skipped';
                        item.statusLabel = 'از قبل موجود ✓';
                    } else if (prog.status === 'paused') {
                        item.status = 'waiting';
                        item.statusLabel = `متوقف (${prog.percent || 0}%)`;
                        state.isPaused = true;
                    } else if (prog.status === 'cancelled') {
                        item.status = 'cancelled';
                        item.statusLabel = 'لغو شد ✕';
                    } else {
                        item.status = 'error';
                        item.statusLabel = prog.status_label || 'خطا ✗';
                        item.errorDetail = prog.error || prog.message;
                    }
                }
            }
            saveState();
        } catch (e) {
            if (myToken !== queueLoopToken) return;
            for (const item of activeItems) {
                delete state.activeProgress[item.item_id];
                if (item.removedByUser) {
                    state.queue = state.queue.filter(
                        (q) => q.item_id !== item.item_id,
                    );
                } else {
                    item.status = 'error';
                    item.statusLabel = 'قطع ارتباط ✗';
                    connectionLost = true;
                }
            }
            saveState();
            break;
        }
    }

    if (myToken !== queueLoopToken) return;

    state.isDownloading = false;
    state.isCancelling = false;
    state.activeProgress = {};

    const hasWaiting = state.queue.some((i) => i.status === 'waiting');

    if (state.queue.length === 0) {
        state.isPaused = false;
        state.statusError = false;
        state.statusText = 'کل صف دانلود پاک و صفر شد.';
    } else if (connectionLost) {
        state.statusError = true;
        state.statusText =
            'ارتباط با سرور پایتون قطع شد! سرور را بررسی کرده و مجدداً تلاش کنید.';
    } else if (state.isPaused && hasWaiting) {
        state.statusError = false;
        state.statusText = 'صف دانلود به صورت موقت متوقف شد.';
    } else {
        state.isPaused = false;
        const failedCount = state.queue.filter((i) =>
            ['error', 'cancelled'].includes(i.status),
        ).length;
        if (!hasWaiting) {
            if (failedCount > 0) {
                state.statusError = true;
                state.statusText = `پردازش صف تمام شد (${failedCount} مورد ناموفق یا لغوشده).`;
            } else {
                state.statusError = false;
                state.statusText = 'پردازش تمام موارد صف به پایان رسید! 🎉';
            }
        }
    }
    saveState();
}
