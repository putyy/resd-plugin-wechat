var WECHAT_INJECTION_CACHE_REVISION = 1;

function endsWith(value, suffix) {
  return value.slice(-suffix.length) === suffix;
}

function firstHeader(headers, name) {
  var expected = name.toLowerCase();
  for (var key in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, key) && key.toLowerCase() === expected) {
      var values = headers[key];
      return values && values.length ? values[0] : "";
    }
  }
  return "";
}

function queryValue(rawUrl, name) {
  var match = new RegExp("[?&]" + name + "=([^&#]*)").exec(rawUrl);
  try { return match ? decodeURIComponent(match[1].replace(/\+/g, " ")) : ""; }
  catch (error) { return ""; }
}

function isHTTPURL(value) {
  return typeof value === "string" && value.length <= 32768 &&
    /^https?:\/\/[^\s/@?#]+(?:[/?#][^\s]*|$)$/i.test(value);
}

function creationTimeMilliseconds(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  if (typeof value !== "number" || !isFinite(value) || value <= 0 ||
      Math.floor(value) !== value || value > 253402300799) return 0;
  return value * 1000;
}

function captureMode(settings) {
  var mode = settings && settings.captureMode;
  return mode === "detail" || mode === "full" ? mode : "playback";
}

function mediaResources(payload, pageUrl, api) {
  var description = payload && typeof payload === "object" && !Array.isArray(payload) ? payload.objectDesc : null;
  if (!payload || ["playing", "image-playing", "detail", "media"].indexOf(payload.event) < 0 || typeof payload.feedId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(payload.feedId) ||
      !description || typeof description !== "object" || Array.isArray(description)) {
    api.log("wechat: resource rejected: invalid playback envelope");
    return [];
  }
  var createdAt = creationTimeMilliseconds(payload.createtime);
  var media = description.media;
  var playing = payload.event === "playing";
  if (!Array.isArray(media) || !media.length || media.length > 128 ||
      (playing && (media.length !== 1 || !isHTTPURL(payload.playbackUrl)))) {
    api.log("wechat: resource rejected: invalid media list");
    return [];
  }

  var resources = [];
  for (var index = 0; index < media.length; index++) {
    var item = media[index] || {};
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    var isImage = Number(item.mediaType) === 9 || Number(description.mediaType) === 9;
    if ((playing && (isImage || !isHTTPURL(item.url))) || (payload.event === "image-playing" && !isImage) ||
        (!isImage && Number(item.mediaType) !== 4 && Number(description.mediaType) !== 4)) continue;
    var rawUrl = playing ? payload.playbackUrl :
      (typeof item.url === "string" ? item.url + (typeof item.urlToken === "string" ? item.urlToken : "") : "");
    if (!isHTTPURL(rawUrl)) continue;
    var specs = normalizeWechatSpecs(item.spec);
    var metadata = {"wechat.fileFormats": specs.map(function (spec) { return spec.fileFormat; }),
      "wechat.specs": specs, "wechat.feedId": payload.feedId};
    if (createdAt) metadata.createdAt = createdAt;
    var processors = [];
    if (!isImage && item.decodeKey && (typeof item.decodeKey !== "string" || !/^\d{1,20}$/.test(item.decodeKey))) {
      api.log("wechat: resource rejected: invalid decode key");
      return [];
    }
    if (!isImage && typeof item.decodeKey === "string" && /^\d{1,20}$/.test(item.decodeKey)) {
      processors.push({
        type: "plugin-wasm",
        options: {processor: "isaac64-prefix", seed: item.decodeKey}
      });
    }

    var trackId = isImage ? "image-primary" : "video-primary";
    var groupKey = isImage ? "wechat:image:feed:" + payload.feedId + ":" + index : "wechat:video:feed:" + payload.feedId;
    var extension = isImage ? ".jpg" : ".mp4";
    var mime = isImage ? "image/jpeg" : "video/mp4";
    if (isImage) {
      var imageFormat = /\.(png|webp|gif|jpe?g)(?:[?#]|$)/i.exec(rawUrl);
      if (imageFormat) {
        var format = imageFormat[1].toLowerCase().replace("jpeg", "jpg");
        extension = "." + format;
        mime = "image/" + (format === "jpg" ? "jpeg" : format);
      }
    }
    var actions = [];
    if (processors.length) {
      actions.push({
        id: "decrypt-local-file",
        data: {options: {seed: item.decodeKey}}
      });
    }
    var size = Number(item.fileSize);
    if (!isFinite(size) || size < 0 || Math.floor(size) !== size || size > 9007199254740991) size = 0;
    resources.push({
      groupKey: groupKey,
      title: typeof description.description === "string" ? description.description.slice(0, 4096) : "",
      coverUrl: isHTTPURL(item.coverUrl) ? item.coverUrl : "",
      kind: isImage ? "media.image" : "media.video",
      tracks: [{
        id: trackId,
        role: isImage ? "image" : "video",
        url: rawUrl,
        mime: mime,
        extension: extension,
        size: size,
        processors: processors
      }],
      requiredTracks: [isImage ? "image" : "video"],
      capabilities: ["download", "preview", "open", "copy"],
      preview: {
        renderer: isImage ? "image" : "video",
        mode: "range-proxy",
        mime: mime,
        trackId: trackId
      },
      metadata: metadata,
      actions: actions,
      source: {pageUrl: isHTTPURL(payload.pageUrl) ? payload.pageUrl : pageUrl}
    });
  }
  return resources;
}

// Keep every query parameter: signatures and stream variants are not aliases.
function liveURLAlias(value) {
  if (!isHTTPURL(value)) return "";
  var match = /^(https?):\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::(\d+))?(\/[^#]*)(?:#.*)?$/i.exec(value);
  if (!match || !/\.flv(?:\?|$)/i.test(match[4])) return "";
  var host = match[2].toLowerCase();
  if (!endsWith(host, ".qq.com") && host !== "pull-m1.wxlivecdn.com") return "";
  var scheme = match[1].toLowerCase();
  var port = match[3] || "";
  if ((scheme === "https" && port === "443") || (scheme === "http" && port === "80")) port = "";
  return "wechat:live-url:" + scheme + "://" + host + (port ? ":" + port : "") + match[4];
}

// TRTC quality variants share a session alias to suppress duplicate captures.
function liveSessionFromAlias(alias) {
  var match = alias && /^wechat:live-url:https?:\/\/[^/]+\/trtc_(\d{1,32})\/orig_(\d{1,32})_[A-Za-z0-9_-]{1,64}\.flv(?:\?|$)/.exec(alias);
  return match ? {id: match[2], alias: "wechat:live-session:" + match[1] + ":" + match[2]} : null;
}

function isWechatPageRequest(request) {
  var headers = request.headers || {};
  return /^https:\/\/channels\.weixin\.qq\.com(?::443)?(?:\/|$)/i.test(firstHeader(headers, "Origin")) ||
    /^https:\/\/channels\.weixin\.qq\.com(?::443)?\//i.test(firstHeader(headers, "Referer"));
}

// Serialized into each patched player module. Every player in a document
// shares one bodyless probe, independently of HTML injection or host sessions.
function installWechatSender() {
  if (window.__resdWechatSender || !/^https:\/\/channels\.weixin\.qq\.com(?::443)?\//i.test(location.href)) return;
  var endpoint = "/res-downloader/wechat";
  var nativeFetch = window.fetch && window.fetch.bind(window);
  var enabled = !!nativeFetch, pending = 0;
  function request(body, signal) {
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var options = {method: body === undefined ? "GET" : "POST", credentials: "omit", referrerPolicy: "no-referrer",
      mode: "same-origin", cache: "no-store", redirect: "error", signal: controller ? controller.signal : signal};
    if (body !== undefined) { options.headers = {"Content-Type": "application/json"}; options.body = body; }
    var timer, abort;
    var deadline = new Promise(function (resolve, reject) {
      abort = function () { if (controller) controller.abort(); reject(new Error("wechat report cancelled")); };
      timer = setTimeout(abort, body === undefined ? 1000 : 5000);
      if (signal) {
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, {once: true});
      }
    });
    var response = Promise.resolve().then(function () {
      if (signal && signal.aborted) throw new Error("wechat report cancelled");
      return nativeFetch(endpoint + (body === undefined ? "?type=probe" : ""), options);
    }).then(function (result) {
      if (!result.ok || result.redirected) throw new Error("wechat report failed");
      return result.json();
    });
    return Promise.race([response, deadline]).finally(function () {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", abort);
    });
  }
  var ready = nativeFetch ? request().then(function (result) {
    return !!result && result.ok === true && result.plugin === "official.wechat";
  }).catch(function () { return false; }) : Promise.resolve(false);
  window.__resdWechatSender = Object.freeze({
    send: function (message, signal) {
      if (!enabled || pending >= 16 || (signal && signal.aborted)) return Promise.resolve({ok: false});
      var body;
      try {
        body = JSON.stringify(message);
        if (typeof body !== "string" || new TextEncoder().encode(body).length > 65536) return Promise.resolve({ok: false});
      } catch (error) { return Promise.resolve({ok: false}); }
      pending++;
      return ready.then(function (available) {
        if (!available || !enabled || (signal && signal.aborted)) return {ok: false};
        return request(body, signal).then(function (result) {
          if (!result || result.ok !== true) enabled = false;
          return result || {ok: false};
        });
      }).catch(function () {
        if (!signal || !signal.aborted) enabled = false;
        return {ok: false};
      }).finally(function () { pending--; });
    }
  });
}

function livePayload(payload, event, api) {
  if (!payload || Array.isArray(payload) || payload.event !== event ||
      typeof payload.roomId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(payload.roomId) ||
      typeof payload.liveId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(payload.liveId) ||
      typeof payload.loadId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(payload.loadId) ||
      typeof payload.active !== "boolean" ||
      !isHTTPURL(payload.playbackUrl) || !/\.flv(?:[?#]|$)/i.test(payload.playbackUrl) ||
      !isHTTPURL(payload.pageUrl) ||
      typeof payload.title !== "string" || payload.title.length > 4096 ||
      typeof payload.author !== "string" || payload.author.length > 512 ||
      typeof payload.coverUrl !== "string" || payload.coverUrl.length > 32768) {
    api.log("wechat: live report rejected: invalid envelope");
    return null;
  }
  return payload;
}

function liveGroup(payload) {
  return "wechat:live:" + payload.roomId + ":" + payload.liveId;
}

function registerLive(payload, api) {
  if (!api.correlate) return;
  var alias = liveURLAlias(payload.playbackUrl);
  if (!alias) return;
  var aliases = [alias];
  var session = liveSessionFromAlias(alias);
  if (session && session.id === payload.liveId) aliases.push(session.alias);
  api.correlate.register({groupKey: liveGroup(payload), trackId: "live-" + payload.loadId, role: "video",
    aliases: aliases});
}

function liveReferer(pageUrl) {
  return /^https:\/\/channels\.weixin\.qq\.com(?::443)?(?:\/|$)/i.test(pageUrl) ?
    pageUrl : "https://channels.weixin.qq.com/web/pages/live";
}

function liveResource(payload) {
  return {
    groupKey: liveGroup(payload), kind: "stream.live",
    title: payload.title || (payload.author ? payload.author + "的直播" : "直播 " + payload.roomId),
    coverUrl: isHTTPURL(payload.coverUrl) ? payload.coverUrl : "",
    tracks: [{id: "live-primary", role: "video", executor: "ffmpeg-hls", url: payload.playbackUrl,
      mime: "video/x-flv", extension: ".flv", headers: {Origin: "https://channels.weixin.qq.com", Referer: liveReferer(payload.pageUrl)}}],
    requiredTracks: ["video"], capabilities: ["download", "preview", "open", "copy"],
    preview: {renderer: "video", mode: "proxy", mime: "video/x-flv", trackId: "live-primary"},
    metadata: {author: payload.author, "wechat.roomId": payload.roomId, "wechat.liveId": payload.liveId,
      "stream.protocol": "flv", "stream.mode": "live", "stream.requiresFFmpeg": true},
    source: {pageUrl: payload.pageUrl}
  };
}

// Register the stream before loading and report it once active, even if paused.
function wechatLivePageBridge() {
  if (window.__resdWechatLive && window.__resdWechatLive.revision === 7) return;
  function snapshot(getRoom, getStream, loadId) {
    var room = getRoom(), stream = getStream();
    if (!room || !stream) return null;
    var description = room.objectDesc || {}, info = room.liveInfo || {}, contact = room.contact || {};
    var cover = description.liveDesc || {}, media = (description.media || [])[0] || {};
    var value = {roomId: String(room.activeRoomId || room.id || ""), liveId: String(room.liveId || info.liveId || ""),
      loadId: loadId, active: stream.active === true, playbackUrl: stream.url, pageUrl: location.href,
      title: String(description.description || "").slice(0, 4096), author: String(contact.nickname || "").slice(0, 512),
      coverUrl: String(room.coverImgUrl || cover.liveFrameUrl || cover.liveCoverUrl ||
        media.fullCoverUrl || media.coverUrl || media.fullThumbUrl || media.thumbUrl || "").slice(0, 32768)};
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(value.roomId) || !/^[A-Za-z0-9_-]{1,128}$/.test(value.liveId) ||
        typeof value.playbackUrl !== "string" || value.playbackUrl.length > 32768 ||
        !/^https?:\/\/[^\s]+\.flv(?:[?#][^\s]*)?$/i.test(value.playbackUrl)) return null;
    return value;
  }
  function send(value, type, signal) {
    return Promise.resolve().then(function () {
      var bridge = window.__resdWechatSender;
      return bridge ? bridge.send(Object.assign({event: type}, value), signal) : {ok: false};
    }).then(function (result) {
      return {ok: result.ok === true, observed: !!(result.data && result.data.observed)};
    });
  }
  function bind(player, getRoom, getStream, getVideo) {
    if (!player || player.__resdLiveBound || typeof getRoom !== "function") return;
    var loadId = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    var initial, video;
    try { initial = snapshot(getRoom, getStream, loadId); video = getVideo(); } catch (error) { return; }
    if (!initial || !video) return;
    player.__resdLiveBound = true;
    var originalLoad = player.load, originalPlay = player.play, originalDestroy = player.destroy;
    var destroyed = false, started = false, loading = false, resolved = false, resolving = false;
    var controller, resolveController, resolveTimer = 0, delay = 100;
    function current(activeOnly) {
      try {
        var value = snapshot(getRoom, getStream, loadId);
        return !destroyed && value && value.roomId === initial.roomId && value.liveId === initial.liveId &&
          value.playbackUrl === initial.playbackUrl && getVideo() === video &&
          (!activeOnly || (value.active && video.isConnected)) ? value : null;
      } catch (error) { return null; }
    }
    function finish(retry) {
      resolving = false;
      if (retry && current(true) && !resolved && !resolveTimer) {
        resolveTimer = setTimeout(function () { resolveTimer = 0; resolveStream(); }, delay);
        delay = Math.min(delay * 2, 1000);
      }
    }
    function resolveStream() {
      try {
        if (!started || resolved || resolving || resolveTimer) return;
        var value = current(true);
        if (!value) return;
        resolving = true;
        resolveController = typeof AbortController === "function" ? new AbortController() : null;
        send(value, "live-stream", resolveController ? resolveController.signal : undefined).then(function (result) {
          if (result && result.ok === true && result.observed === true) resolved = true;
          finish(!!result && result.ok === true && !resolved);
        }).catch(function () { finish(true); });
      } catch (error) { finish(false); }
    }
    player.load = function () {
      if (destroyed || loading) return;
      var receiver = this, args = arguments;
      loading = true;
      var timer;
      controller = typeof AbortController === "function" ? new AbortController() : null;
      var timeout = new Promise(function (resolve) { timer = setTimeout(function () {
        if (controller) controller.abort();
        resolve(null);
      }, 1000); });
      Promise.race([send(initial, "live-ready", controller ? controller.signal : undefined).catch(function () { return null; }), timeout]).then(function () {
        clearTimeout(timer); loading = false;
        if (current(false)) { started = true; originalLoad.apply(receiver, args); resolveStream(); }
      });
    };
    // Activating a preloaded stream need not create a new network request.
    if (typeof originalPlay === "function") player.play = function () {
      resolveStream();
      return originalPlay.apply(this, arguments);
    };
    player.destroy = function () {
      destroyed = true;
      if (controller) controller.abort();
      if (resolveController) resolveController.abort();
      if (resolveTimer) clearTimeout(resolveTimer);
      return originalDestroy.apply(this, arguments);
    };
  }
  window.__resdWechatLive = {revision: 7, bind: bind};
}

function injectWechatLiveHooks(body, target, api) {
  var marker = "/* resd-wechat-stream:" + target + " */";
  if (body.indexOf(marker) >= 0) return body;
  var id = "[$A-Z_a-z][$\\w]*", changed = body;
  if (target === "live") {
    var start = body.indexOf('name:"FlvCorePlayer"');
    var section = start < 0 ? "" : body.slice(start);
    var setup = new RegExp("setup\\((" + id + "),\\{emit:" + id + "\\}\\)\\{").exec(section);
    // Resolve this build's room-store export instead of hardcoding its local alias.
    var storeImport = new RegExp("\\bby as (" + id + ")\\b").exec(body);
    var room = storeImport && new RegExp("(" + id + ")=" + storeImport[1].replace(/\$/g, "\\$") + "\\(\\)").exec(section);
    var video = new RegExp("(" + id + ")\\.value\\.addEventListener\\(\"playing\",").exec(section);
    var load = new RegExp("(" + id + ")\\.value\\.load\\(\\)").exec(section);
    if (setup && room && video && load) {
      var bind = 'window.__resdWechatLive.bind(' + load[1] + '.value,function(){return ' + room[1] +
        '},function(){return ' + setup[1] + '.stream},function(){return ' + video[1] + '.value}),';
      changed = body.slice(0, start + load.index) + bind + body.slice(start + load.index);
    }
  } else if (target === "live-preview") {
    // The preview passes its own room getter to the shared FLV player helper.
    var preview = /emits:\["preview-end","error-or-end"\],setup\(([$\w]+),[$\w]+\)\{/.exec(body);
    var call = preview && new RegExp("\\{videoRef:" + id + ",isPlaying:" + id + "\\}=(" + id + ")\\((" + id + "),(" + id + "),").exec(body.slice(preview.index));
    if (call) {
      var position = preview.index + call.index + call[0].length;
      var depth = 1, quote = "", end = position;
      for (; end < body.length && depth; end++) {
        var ch = body[end];
        if (quote) { if (ch === "\\") end++; else if (ch === quote) quote = ""; }
        else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
        else if (ch === "(") depth++;
        else if (ch === ")") depth--;
      }
      var helper = new RegExp("function " + call[1].replace(/\$/g, "\\$") + "\\((" + id + "),(" + id + "),((?:" + id + ",){4}" + id + ")\\)\\{").exec(body);
      var helperSection = helper && body.slice(helper.index, preview.index);
      var previewVideo = helperSection && new RegExp("(" + id + ")\\.value\\.addEventListener\\(\"playing\",").exec(helperSection);
      var previewLoad = helperSection && new RegExp("(" + id + ")\\.value\\.load\\(\\)").exec(helperSection);
      if (!depth && helper && previewVideo && previewLoad) {
        changed = body.slice(0, end - 1) + ',function(){return ' + preview[1] + '.obj}' + body.slice(end - 1);
        var bindPreview = 'window.__resdWechatLive.bind(' + previewLoad[1] + '.value,__resdLiveRoom,function(){return {url:' +
          helper[1] + '.value,active:' + helper[2] + '.value}},function(){return ' + previewVideo[1] + '.value}),';
        var loadPosition = helper.index + previewLoad.index;
        changed = changed.slice(0, loadPosition) + bindPreview + changed.slice(loadPosition);
        changed = changed.slice(0, helper.index) + changed.slice(helper.index).replace(helper[0], helper[0].slice(0, -2) + ',__resdLiveRoom){');
      }
    }
  }
  if (changed === body) { api.log("wechat: " + target + " stream hook did not match"); return body; }
  api.log("wechat: " + target + " stream hook installed");
  return marker + "\n(" + installWechatSender.toString() + ")();\n(" + wechatLivePageBridge.toString() + ")();\n" + changed;
}

// Serialized into the site's modules; this function is never run in the host VM.
function wechatPlaybackPageBridge() {
  if (window.__resdWechatPlayback && window.__resdWechatPlayback.revision === 4) return;
  var sent = new Map();
  function report(feed, playbackUrl, video, player) {
    try {
      if (!video && player && player.tech_ && typeof player.tech_.el === "function") video = player.tech_.el();
      if (player && typeof player.currentSource === "function") {
        var source = player.currentSource();
        if (source && typeof source.src === "string" && /^https?:\/\//.test(source.src)) playbackUrl = source.src;
      }
      if (!feed || feed.isImage || !video || !video.isConnected || typeof video.paused !== "boolean" || video.paused || video.ended ||
          typeof playbackUrl !== "string" || !/^https?:\/\//.test(playbackUrl)) return;
      var feedId = String(feed.id || "");
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(feedId)) return;
      var media = feed.media;
      if (!media || !media.url) return;
      var raw = feed.objectDescMedia || {};
      var item = {
        mediaType: 4, url: media.url, urlToken: media.urlToken || "",
        decodeKey: media.decodeKey || "", fileSize: raw.url === media.url ? raw.fileSize || 0 : 0,
        coverUrl: media.fullCoverUrl || media.coverUrl || media.fullThumbUrl || media.thumbUrl || "",
        spec: (Array.isArray(media.spec) ? media.spec : []).slice(0, 64).concat(
          media.hdrSpec && Array.isArray(media.hdrSpec.hdrList) ? media.hdrSpec.hdrList.slice(0, 64) : []).map(function (spec) {
          return spec && {fileFormat: spec.fileFormat, width: spec.width, height: spec.height,
            bitRate: spec.bitRate, codingFormat: spec.codingFormat, dynamicRangeType: spec.dynamicRangeType};
        })
      };
      var payload = {
        event: "playing", feedId: feedId, playbackUrl: playbackUrl, pageUrl: location.href,
        createtime: feed.createtime,
        objectDesc: {description: String(feed.objectDesc && feed.objectDesc.description || "").slice(0, 4096), media: [item]}
      };
      var body = JSON.stringify(payload);
      if (body.length > 65536 || sent.get(feedId) === body) return;
      sent.delete(feedId);
      sent.set(feedId, body);
      while (sent.size > 256) sent.delete(sent.keys().next().value);
      var bridge = window.__resdWechatSender;
      if (!bridge) { sent.delete(feedId); return; }
      bridge.send(payload).then(function (result) {
        if (!result.ok && sent.get(feedId) === body) sent.delete(feedId);
      }).catch(function () {
        if (sent.get(feedId) === body) sent.delete(feedId);
      });
    } catch (error) {
      // Diagnostics must never interrupt the site's playback callbacks.
      if (feedId && sent.get(feedId) === body) sent.delete(feedId);
    }
  }
  function listener(getFeed, getURL, isActive) {
    try {
      var id = String(getFeed().id || "");
      var url = getURL();
      return function (event) {
        try {
          var feed = getFeed();
          if (isActive() && String(feed.id || "") === id && getURL() === url) report(feed, url, event.target);
        } catch (error) {}
      };
    } catch (error) { return function () {}; }
  }
  window.__resdWechatPlayback = {revision: 4, report: report, listener: listener};
}

function injectWechatHooks(body, target, api) {
  var marker = "/* resd-wechat-playing:" + target + " */";
  if (body.indexOf(marker) >= 0) return body;
  var component = target === "main" ? "VideoPlayer" : "Preview";
  var start = body.indexOf('__name:"' + component + '"');
  if (start < 0) {
    api.log("wechat: " + target + " player component did not match");
    return body;
  }
  var end = body.indexOf('__name:"', start + 8);
  if (end < 0) end = body.length;
  var section = body.slice(start, end);
  var identifier = "[$A-Z_a-z][$\\w]*";
  var setup = new RegExp("setup\\((" + identifier + "),\\{emit:" + identifier + "\\}\\)\\{").exec(section);
  var changed = section;
  if (setup && target === "main") {
    var eventList = '["loadstart","loadedmetadata","durationchange","progress","canplaythrough","play","playing","timeupdate","waiting","pause","seeking","ratechange","ended"]';
    var eventStart = section.indexOf(eventList + ".forEach(");
    var url = new RegExp("\\b(" + identifier + ")=" + identifier + "\\(\\(\\)=>\\{(?:var [^;]+;)?const\\{feed:").exec(section);
    var video = new RegExp("\\.video\\((" + identifier + ")\\.value,").exec(section);
    if (eventStart >= 0 && url && video) {
      var events = section.slice(eventStart);
      var loop = new RegExp("\\.forEach\\((" + identifier + ")=>\\{").exec(events);
      if (loop) {
        var event = loop[1].replace(/\$/g, "\\$");
        var player = new RegExp("\\(" + identifier + "=(" + identifier + ")\\.value\\)==null\\|\\|" + identifier + "\\.on\\(" + event + ",").exec(events);
        var forward = new RegExp("(" + identifier + ")\\(" + event + "\\)\\)\\}\\)\\}\\)").exec(events);
        if (forward && player) {
          var call = forward[1] + "(" + loop[1] + ")";
          var position = eventStart + forward.index;
          var report = '(' + loop[1] + '==="playing"&&' + setup[1] + '.active&&window.__resdWechatPlayback.report(' +
            setup[1] + '.feed,' + url[1] + '.value.url,' + video[1] + '.value,' + player[1] + '.value),' + call + ')';
          changed = section.slice(0, position) + report + section.slice(position + call.length);
        }
      }
    }
  } else if (setup && target === "preview") {
    var preview = new RegExp("(" + identifier + ")\\.value\\?[^?]{0,80}\\{key:0,src:(" + identifier + ")\\.value,url:\\2\\.value,seed:").exec(section);
    var handlers = /onPlay:[$\w]+,onPause:[$\w]+,onSeeking:[$\w]+,onLoadeddata:[$\w]+,onNetworkError:[$\w]+/.exec(section);
    var props = '["src","url","seed","duration","keepalive","feed-id","class","ml-extends","style"]';
    if (preview && handlers && section.indexOf(props) >= 0) {
      var listener = 'onPlaying:window.__resdWechatPlayback.listener(function(){return ' + setup[1] + '.feed},' +
        'function(){return ' + preview[2] + '.value},function(){return ' + preview[1] + '.value&&!'+ setup[1] + '.disablePlay}),';
      changed = section.slice(0, handlers.index) + listener + section.slice(handlers.index);
      changed = changed.replace(props, props.slice(0, -1) + ',"onPlaying"]');
    }
  }
  if (changed === section) {
    api.log("wechat: " + target + " playing hook did not match");
    return body;
  }
  api.log("wechat: " + target + " playing hook installed");
  return marker + "\n(" + installWechatSender.toString() + ")();\n(" + wechatPlaybackPageBridge.toString() + ")();\n" + body.slice(0, start) + changed + body.slice(end);
}

// Shared by the model getter, detail response and image player. Read raw
// objectDesc only: accessing feed.media here would re-enter the getter hook.
function wechatObjectPageBridge() {
  if (window.__resdWechatObjects) return;
  var sent = new Map();
  function report(feed, event) {
    try {
      var description = feed && feed.objectDesc;
      var feedId = String(feed && feed.id || "");
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(feedId) || !description ||
          !Array.isArray(description.media) || !description.media.length || description.media.length > 128) return;
      if (!description.media.some(function (item) {
        var type = Number(item && item.mediaType || description.mediaType);
        return item && (type === 4 || type === 9) && typeof item.url === "string" && /^https?:\/\//i.test(item.url);
      })) return;
      var payload = {event: event, feedId: feedId, pageUrl: location.href, createtime: feed.createtime,
        objectDesc: {description: String(description.description || "").slice(0, 4096),
          mediaType: description.mediaType,
          media: description.media.map(function (item) {
            item = item || {};
            return {mediaType: item.mediaType || description.mediaType, url: item.url, urlToken: item.urlToken,
              decodeKey: item.decodeKey, fileSize: item.fileSize,
              coverUrl: item.fullCoverUrl || item.coverUrl || item.fullThumbUrl || item.thumbUrl,
              spec: (Array.isArray(item.spec) ? item.spec : []).slice(0, 64).concat(
                item.hdrSpec && Array.isArray(item.hdrSpec.hdrList) ? item.hdrSpec.hdrList.slice(0, 64) : []).map(function (spec) {
                return spec && {fileFormat: spec.fileFormat, width: spec.width, height: spec.height,
                  bitRate: spec.bitRate, codingFormat: spec.codingFormat, dynamicRangeType: spec.dynamicRangeType};
              })};
          })}};
      var body = JSON.stringify(payload), key = event + ":" + feedId;
      if (body.length > 65536 || sent.get(key) === body) return;
      var sender = window.__resdWechatSender;
      if (!sender) return;
      sent.delete(key);
      sent.set(key, body);
      while (sent.size > 256) sent.delete(sent.keys().next().value);
      sender.send(payload).then(function (result) {
        if (!result.ok && sent.get(key) === body) sent.delete(key);
      }).catch(function () { if (sent.get(key) === body) sent.delete(key); });
    } catch (error) { /* Capture must not interrupt the site's getter or player. */ }
  }
  window.__resdWechatObjects = {report: report};
}

function objectBridgeSource() {
  return "\n(" + installWechatSender.toString() + ")();\n(" + wechatObjectPageBridge.toString() + ")();\n";
}

function injectWechatObjectHooks(body, mode, api) {
  var marker = "/* resd-wechat-objects */";
  if (body.indexOf(marker) >= 0) return body;
  var next = body;
  if (mode === "full") {
    next = next.replace(/get\s*media\(\)\{/g,
      'get media(){window.__resdWechatObjects.report(this,"media");');
    api.log("wechat: media getter hook " + (next !== body ? "installed" : "did not match"));
  }
  var changed = next.replace(/async\s*finderGetCommentDetail\((\w+)\)\s*\{return(.*?)\s*}\s*async/g,
    function (_, argument, expression) {
      return "async finderGetCommentDetail(" + argument + "){var resdDetail=await " + expression +
        ';if(resdDetail&&resdDetail.data&&resdDetail.data.object){window.__resdWechatObjects.report(resdDetail.data.object,"detail");}' +
        "return resdDetail;}async";
    });
  api.log("wechat: detail hook " + (changed !== next ? "installed" : "did not match"));
  return changed === body ? body : marker + objectBridgeSource() + changed;
}

function injectWechatImageHook(body, api) {
  var marker = "/* resd-wechat-image-playing */";
  if (body.indexOf(marker) >= 0) return body;
  var start = body.indexOf('__name:"ImagePlayer"');
  if (start < 0) { api.log("wechat: image player did not match"); return body; }
  var end = body.indexOf('__name:"', start + 8);
  if (end < 0) end = body.length;
  var section = body.slice(start, end);
  var setup = /setup\(([$\w]+),\{expose:[$\w]+,emit:([$\w]+)\}\)\{/.exec(section);
  var changed = section;
  if (setup) {
    var emitAlias = new RegExp("\\b([$\\w]+)=" + setup[2].replace(/\$/g, "\\$") + "[,;]").exec(section);
    if (emitAlias) {
      var play = emitAlias[1] + '("play")';
      changed = section.replace(play, '(' + setup[1] + '.active&&window.__resdWechatObjects.report(' +
        setup[1] + '.feed,"image-playing"),' + play + ')');
    }
  }
  if (changed === section) { api.log("wechat: image play hook did not match"); return body; }
  api.log("wechat: image play hook installed");
  return marker + objectBridgeSource() + body.slice(0, start) + changed + body.slice(end);
}

function playbackReport(payload, pageUrl, api) {
  var resources = mediaResources(payload, pageUrl, api);
  if (api.correlate) resources.forEach(function (resource) {
    var track = resource.tracks[0];
    var alias = track.role === "video" ? finderVideoAlias(track.url) : "";
    if (alias) {
      var observed = (api.correlate.find(alias) || []).find(function (ref) {
        return ref.groupKey.indexOf("wechat:video:cdn:") === 0;
      });
      if (observed) resource.groupKey = observed.groupKey;
    }
    api.correlate.register({groupKey: resource.groupKey, trackId: track.id, role: track.role,
      aliases: alias && alias !== track.url ? [track.url, alias] : [track.url]});
  });
  return resources;
}

function liveReport(payload, type, api) {
  var live = livePayload(payload, type, api);
  if (!live || (type === "live-stream" && !live.active)) {
    api.log("wechat: " + type + " rejected");
    return {ok: false};
  }
  registerLive(live, api);
  if (type === "live-ready") return {ok: true, data: {observed: false}, resources: []};
  api.log("wechat: live-stream accepted");
  return {ok: true, data: {observed: true}, resources: [liveResource(live)]};
}

function handleWechatMessage(message, api, settings) {
  if (!message || typeof message !== "object" || Array.isArray(message) ||
      !isHTTPURL(message.pageUrl)) return {ok: false};
  var body = JSON.stringify(message);
  if (body.length > 65536) return {ok: false};
  if (message.event === "live-ready" || message.event === "live-stream") return liveReport(message, message.event, api);
  if (["playing", "image-playing", "detail", "media"].indexOf(message.event) >= 0) {
    var mode = captureMode(settings);
    var allowed = mode === "full" || (mode === "detail" ? message.event === "detail" :
      message.event === "playing" || message.event === "image-playing");
    // A cached page may still send events from the previous mode. Ignore them
    // successfully so the shared sender remains available for live streams.
    if (!allowed) return {ok: true, resources: [], data: {ignored: true, captureMode: mode}};
    var resources = playbackReport(message, message.pageUrl, api);
    if (resources.length) api.log("wechat: playback report accepted");
    return {ok: resources.length > 0, resources: resources, data: {captureMode: mode, resourceCount: resources.length}};
  }
  return {ok: false};
}

function handleWechatRequest(request, api, settings) {
  function reply(status, result) {
    return {decision: "stop", handled: true, resources: result.resources || [], syntheticResponse: {
      statusCode: status, headers: {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"},
      body: JSON.stringify({ok: result.ok === true, plugin: "official.wechat", data: result.data})
    }};
  }
  if (request.method === "GET" && queryValue(request.url, "type") === "probe") {
    api.log("wechat: sender probe accepted");
    return reply(200, {ok: true, data: {captureMode: captureMode(settings), reportVersion: 1}});
  }
  if (request.method !== "POST") return reply(405, {ok: false});
  if (!/^application\/json(?:;|$)/i.test(firstHeader(request.headers || {}, "Content-Type"))) return reply(415, {ok: false});
  if (request.truncated || typeof request.body !== "string" || request.body.length > 65536) return reply(413, {ok: false});
  // The host VM has no TextEncoder; count UTF-8 bytes before parsing JSON.
  try {
    if (encodeURIComponent(request.body).replace(/%[0-9A-F]{2}/g, "x").length > 65536) return reply(413, {ok: false});
  } catch (error) { return reply(400, {ok: false}); }
  try { return reply(200, handleWechatMessage(JSON.parse(request.body), api, settings)); }
  catch (error) { api.log("wechat: report rejected: invalid request data"); return reply(400, {ok: false}); }
}

function finderVideoAlias(url) {
  if (!isHTTPURL(url)) return "";
  var match = /^https:\/\/finder\.video\.qq\.com(?::443)?(\/(?:[^?#]*\/)?stodownload)(?:\?([^#]*))?(?:#.*)?$/i.exec(url);
  if (!match) return "";
  // The player assigns a fresh _pUid_ to each request for the same media.
  var query = (match[2] || "").split("&").filter(function (parameter) {
    return parameter && !/^_pUid_(?:=|$)/.test(parameter);
  }).join("&");
  return "https://finder.video.qq.com" + match[1] + (query ? "?" + query : "");
}

function finderVideoResource(request, response, alias, api) {
  // A compact, stable key keeps concurrent responses in the same catalog group.
  var forward = 0x811c9dc5;
  var backward = 0x9e3779b9;
  for (var index = 0; index < alias.length; index++) {
    forward = Math.imul(forward ^ alias.charCodeAt(index), 0x01000193);
    backward = Math.imul(backward ^ alias.charCodeAt(alias.length - index - 1), 0x01000193);
  }
  var groupKey = "wechat:video:cdn:" + (forward >>> 0).toString(16) + ":" + (backward >>> 0).toString(16);
  var headers = response.headers || {};
  var match = response.statusCode === 206 ?
    /^bytes \d+-\d+\/(\d+)$/.exec(firstHeader(headers, "Content-Range")) :
    /^(\d+)$/.exec(firstHeader(headers, "Content-Length"));
  var size = match ? Number(match[1]) : 0;
  if (api.correlate) {
    api.correlate.register({groupKey: groupKey, trackId: "video-primary", role: "video", aliases: [alias]});
  }
  return {
    groupKey: groupKey,
    kind: "media.video",
    tracks: [{id: "video-primary", role: "video", url: request.url, mime: "video/mp4",
      extension: ".mp4", size: Number.isSafeInteger(size) ? size : 0}],
    requiredTracks: ["video"],
    capabilities: ["open", "copy"],
    source: {domain: "finder.video.qq.com"}
  };
}

function onObservation(observation, api) {
  var request = observation.request;
  var response = observation.response;
  var mode = captureMode(observation.settings);
  var cacheVersion = api.pluginVersion + "-" + WECHAT_INJECTION_CACHE_REVISION + "-" + mode;
  var host = (request.host || "").toLowerCase().replace(/:\d+$/, "");
  var path = request.path;

  if (observation.stage === "request" && host === "channels.weixin.qq.com" && path === "/res-downloader/wechat") {
    return handleWechatRequest(request, api, observation.settings);
  }

  if (observation.stage !== "response" || !response || (response.statusCode !== 200 && response.statusCode !== 206 && response.statusCode !== 304)) {
    return {decision: "continue"};
  }

  var contentType = (response.contentType || "").toLowerCase();
  var liveAlias = liveURLAlias(request.url);
  if (liveAlias) {
    var liveRefs = api.correlate ? (api.correlate.find(liveAlias) || []).filter(function (ref) {
      return ref.role === "video" && /^live-[A-Za-z0-9_-]{1,64}$/.test(ref.trackId);
    }) : [];
    var streamMIME = /^(?:video\/(?:x-flv|flv)|audio\/video|(?:application|binary)\/octet-stream)(?:;|$)/.test(contentType);
    var session = liveSessionFromAlias(liveAlias);
    var knownSession = session && api.correlate && (api.correlate.find(session.alias) || []).some(function (ref) {
      return ref.role === "video" && /^live-[A-Za-z0-9_-]{1,64}$/.test(ref.trackId) && endsWith(ref.groupKey, ":" + session.id);
    });
    // Home previews can arrive before any room metadata, and can select a
    // different quality than the detail player. Claim only recognizable TRTC
    // streams with WeChat page context, not unrelated traffic on the CDN.
    return {decision: "continue", handled: liveRefs.length > 0 ||
      !!(session && streamMIME && (knownSession || isWechatPageRequest(request)))};
  }
  if (response.statusCode === 304) return {decision: "continue"};
  var mediaResponse = contentType.indexOf("video/") === 0 ||
    (/^(application|binary)\/octet-stream(?:;|$)/.test(contentType) && /(?:\/20302\/|\/stodownload|\.mp4$)/i.test(path));
  if (mediaResponse && (host === "qq.com" || endsWith(host, ".qq.com"))) {
    var headers = request.headers || {};
    var channelContext = isWechatPageRequest(request);
    var alias = host === "finder.video.qq.com" ? finderVideoAlias(request.url) : "";
    var known = api.correlate && ((api.correlate.find(request.url) || []).length > 0 ||
      (alias && alias !== request.url && (api.correlate.find(alias) || []).length > 0));
    // HTTP cannot distinguish an active player from a preloading player.
    if (mode === "full" && channelContext && alias && !known &&
        request.method === "GET" && /^video\/mp4(?:;|$)/.test(contentType)) {
      return {decision: "continue", handled: true, resources: [finderVideoResource(request, response, alias, api)]};
    }
    // Finder's headerless media traffic is also used by the WeChat desktop
    // player. Keep its existing suppression when no page context is supplied.
    var headerlessFinder = host === "finder.video.qq.com" && !firstHeader(headers, "Origin") && !firstHeader(headers, "Referer");
    return {decision: "continue", handled: channelContext || known || headerlessFinder};
  }

  if (response.truncated) return {decision: "continue"};
  var body = response.body || "";
  var changed = false;
  var suffix = ".js?v=" + cacheVersion + "\"";
  if (host === "channels.weixin.qq.com" && path.indexOf("/web/pages/") === 0) {
    var pageBody = body.split(".js\"").join(suffix);
    changed = changed || pageBody !== body;
    body = pageBody;
  }

  if (endsWith(host, "res.wx.qq.com")) {
    if (endsWith(request.url, ".js?v=" + cacheVersion)) {
      var dependencyBody = body.split(".js\"").join(suffix);
      changed = changed || dependencyBody !== body;
      body = dependencyBody;
    }
    var target = path.indexOf("/FinderHome.publish") >= 0 ? "main" :
      path.indexOf("/AuthorObjectCard.vue_vue_type_style_index_1_lang.publish") >= 0 ? "preview" : "";
    if (target && mode !== "detail" && !response.truncated) {
      var injected = injectWechatHooks(body, target, api);
      changed = changed || injected !== body;
      body = injected;
    }
    if (target === "main" && mode !== "detail") {
      var imageInjected = injectWechatImageHook(body, api);
      changed = changed || imageInjected !== body;
      body = imageInjected;
    }
    if (mode !== "playback" && path.indexOf("/virtual_svg-icons-register.publish") >= 0) {
      var objectInjected = injectWechatObjectHooks(body, mode, api);
      changed = changed || objectInjected !== body;
      body = objectInjected;
    }
    var liveTarget = path.indexOf("/useViewportProbe.publish") >= 0 ? "live" :
      path.indexOf("/LiveStatBox.publish") >= 0 ? "live-preview" : "";
    if (liveTarget) {
      var liveInjected = injectWechatLiveHooks(body, liveTarget, api);
      changed = changed || liveInjected !== body;
      body = liveInjected;
    }
  }

  return changed ? {decision: "continue", patch: {body: body}} : {decision: "continue"};
}

function normalizeWechatSpecs(values) {
  if (!Array.isArray(values)) return [];
  var seen = {}, result = [];
  function positive(value) {
    var number = Number(value);
    return isFinite(number) && number > 0 && number <= 9007199254740991 ? number : 0;
  }
  values.slice(0, 128).forEach(function (spec) {
    if (!spec || typeof spec.fileFormat !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(spec.fileFormat) ||
        spec.fileFormat === "xV0" || seen["spec:" + spec.fileFormat]) return;
    seen["spec:" + spec.fileFormat] = true;
    result.push({fileFormat: spec.fileFormat, width: positive(spec.width), height: positive(spec.height),
      bitRate: positive(spec.bitRate), codingFormat: spec.codingFormat === "h265" ? "h265" :
        spec.codingFormat === "h264" ? "h264" : "", dynamicRangeType: positive(spec.dynamicRangeType)});
  });
  return result;
}

function createDownloadPlan(input) {
  var resource = input.resource;
  var options = input.options || {};
  if (resource.kind === "stream.live") {
    var liveTrack = resource.tracks[0];
    return {inputs: [{id: liveTrack.id, executor: "ffmpeg-hls", url: liveTrack.url,
      headers: liveTrack.headers || {}, extension: liveTrack.extension || ".flv"}],
      output: {input: liveTrack.id, extension: liveTrack.extension || ".flv"}};
  }
  var settings = options.settings || {};
  var qualityModes = {"default": 0, "high": 1, "medium": 2, "low": 3};
  var quality = resource.kind === "media.image" ? 0 : qualityModes[settings.quality] || 0;
  var primaryTrack = resource.tracks && resource.tracks.length ? resource.tracks[0] : {};
  var rawUrl = primaryTrack.url;
  var metadata = resource.metadata || {};
  var specs = normalizeWechatSpecs(metadata["wechat.specs"]);

  if (quality > 0 && specs.length) {
    specs.sort(function (a, b) {
      var pixelsA = a.width * a.height, pixelsB = b.width * b.height;
      if (pixelsA !== pixelsB) return pixelsB - pixelsA;
      return b.bitRate - a.bitRate;
    });
    var choices = [specs[0], specs[Math.floor(specs.length / 2)], specs[specs.length - 1]];
    rawUrl = setQueryValue(rawUrl, "X-snsvideoflag", choices[quality - 1].fileFormat);
  }

  return {
    inputs: [{
      id: primaryTrack.id || "primary",
      executor: "http-file",
      url: rawUrl,
      headers: primaryTrack.headers || {},
      extension: primaryTrack.extension || "",
      processors: primaryTrack.processors || []
    }],
    output: {
      input: primaryTrack.id || "primary",
      extension: primaryTrack.extension || ""
    }
  };
}

function setQueryValue(rawUrl, name, value) {
  var fragmentIndex = rawUrl.indexOf("#");
  var fragment = fragmentIndex < 0 ? "" : rawUrl.slice(fragmentIndex);
  var base = fragmentIndex < 0 ? rawUrl : rawUrl.slice(0, fragmentIndex);
  var queryIndex = base.indexOf("?");
  var query = queryIndex < 0 ? [] : base.slice(queryIndex + 1).split("&");
  var kept = query.filter(function (part) { return part && part.split("=")[0] !== name; });
  kept.push(name + "=" + encodeURIComponent(value));
  return (queryIndex < 0 ? base : base.slice(0, queryIndex)) + "?" + kept.join("&") + fragment;
}
