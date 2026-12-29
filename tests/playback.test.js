const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const samples = require("./component-samples");

const source = fs.readFileSync(path.join(__dirname, "../main.js"), "utf8");
const plugin = vm.createContext({});
vm.runInContext(source, plugin);
const api = {pluginVersion: "1.0.5", log() {}};

function feed(id = "example-one") {
  const media = {url: "https://finder.video.qq.com/example.mp4", decodeKey: "2136343393", spec: [{fileFormat: "hd"}]};
  return {id, media, objectDescMedia: media, createtime: 1774790002,
    objectDesc: {description: "Example video", media: [media]},
    videoUrl: media.url + "?token=example&X-snsvideoflag=hd"};
}

function hookSample(name) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, "../fixtures/" + name + "-hook.json"), "utf8")).observation.response.body;
}

function page(target, options = {}) {
  const requests = [];
  const handlers = new Map();
  const video = {isConnected: true, paused: true, ended: false};
  const instance = {on(type, handler) { handlers.set(type, handler); }, pause() { video.paused = true; }, tech_: {el: () => video}};
  const sandbox = {Map, location: {href: "https://channels.weixin.qq.com/web/pages/feed"},
    __resdWechatSender: {send(payload) { requests.push({body: JSON.stringify(payload)}); return Promise.resolve({ok: true}); }},
    component: (value) => value,
    computed: (get) => ({get value() { return get(); }}),
    ref: (value) => ({value: options.nativeRef === false && value === video ? null : value}), video, instance,
    tracker: {video() {}}, valid: () => true,
    wrapper: (value) => value, open() {}, PreviewVideo: {},
    create: (component, props, children, flags, dynamicProps) => ({props, dynamicProps})};
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  const body = options.body || samples[target];
  const patched = plugin.injectWechatHooks(body, target, api);
  assert.notEqual(patched, body);
  new vm.Script(patched);
  vm.runInContext(patched, context);
  return {requests, handlers, video, context, definition: vm.runInContext("definition", context)};
}

test("main player emits only after playing and only for its active work", () => {
  const p = page("main");
  const props = {feed: feed(), active: false};
  const siteEvents = [];
  p.definition.setup(props, {emit: (event) => siteEvents.push(event)});
  for (const event of ["loadstart", "loadedmetadata", "canplaythrough", "play"]) p.handlers.get(event)();
  assert.equal(p.requests.length, 0);
  p.video.paused = false;
  p.handlers.get("playing")();
  assert.equal(p.requests.length, 0);
  props.active = true;
  p.handlers.get("playing")();
  p.handlers.get("playing")();
  assert.equal(p.requests.length, 1);
  const payload = JSON.parse(p.requests[0].body);
  assert.equal(payload.feedId, props.feed.id);
  assert.equal(payload.playbackUrl, props.feed.videoUrl);
  assert.equal(payload.objectDesc.media.length, 1);
  assert.ok(siteEvents.includes("playing"));
  assert.equal(siteEvents.filter((event) => event === "playing").length, 3);
});

test("preview keeps its original callbacks and rejects events from a recycled card", () => {
  const p = page("preview");
  const props = {feed: feed(), active: true, disablePlay: false};
  const render = p.definition.setup(props, {emit() {}});
  const first = render({}, []);
  assert.ok(first.dynamicProps.includes("onPlaying"));
  first.props.onPlay();
  first.props.onLoadeddata();
  assert.equal(p.requests.length, 0);
  p.video.paused = false;
  first.props.onPlaying({target: p.video});
  assert.equal(p.requests.length, 1);
  props.feed = feed("example-two");
  first.props.onPlaying({target: p.video});
  assert.equal(p.requests.length, 1);
  const second = render({}, []);
  second.props.onPlaying({target: p.video});
  assert.equal(JSON.parse(p.requests[1].body).feedId, "example-two");
  props.disablePlay = true;
  second.props.onPlaying({target: p.video});
  assert.equal(p.requests.length, 2);
});

test("detached or paused media never causes a playback report", () => {
  const p = page("main");
  p.definition.setup({feed: feed(), active: true}, {emit() {}});
  p.handlers.get("playing")();
  p.video.paused = false;
  p.video.isConnected = false;
  p.handlers.get("playing")();
  assert.equal(p.requests.length, 0);
});

test("plain HTML5 playback resolves the native tech element and retains player-added parameters", () => {
  const p = page("main", {nativeRef: false});
  const selected = feed();
  selected.media.decodeKey = "";
  const props = {feed: selected, active: true};
  const result = p.definition.setup(props, {emit() {}});
  result.player.currentSource = () => ({src: selected.videoUrl + "&taskid=example-task"});
  p.video.paused = false;
  p.handlers.get("playing")();
  assert.equal(p.requests.length, 1);
  assert.equal(JSON.parse(p.requests[0].body).playbackUrl, selected.videoUrl + "&taskid=example-task");
});

test("metadata access and detail APIs no longer get capture hooks", () => {
  const untouched = 'class Feed { get media(){return this.value} async finderGetCommentDetail(input){return this.load(input)} }';
  assert.equal(plugin.injectWechatHooks(untouched, "main", api), untouched);
  assert.equal(plugin.injectWechatHooks(untouched, "preview", api), untouched);
});

test("default downloads preserve the player URL and quality overrides replace one parameter", () => {
  const observed = "https://finder.video.qq.com/example.mp4?token=example%2Bvalue&X-snsvideoflag=sd&web=1";
  const resource = {tracks: [{id: "video-primary", url: observed, extension: ".mp4"}],
    metadata: {"wechat.specs": [{fileFormat: "sd", width: 640, height: 360, bitRate: 500},
      {fileFormat: "hd", width: 1920, height: 1080, bitRate: 2000}]}};
  const resolve = (quality) => plugin.createDownloadPlan({resource, options: {settings: {quality}}});
  assert.equal(resolve("default").inputs[0].url, observed);
  const high = resolve("high").inputs[0].url;
  assert.equal(new URL(high).searchParams.getAll("X-snsvideoflag").length, 1);
  assert.equal(new URL(high).searchParams.get("X-snsvideoflag"), "hd");
  assert.ok(high.includes("token=example%2Bvalue"));
  assert.ok(high.includes("web=1"));
});

test("generic suppression claims player preloads without swallowing article media", () => {
  const response = (host, origin, contentType = "video/mp4", pathname = "/example.mp4") => plugin.onObservation({
    stage: "response", request: {host, path: pathname, url: "https://" + host + pathname,
      headers: origin ? {Origin: [origin]} : {}}, response: {statusCode: 206, contentType}
  }, {...api, correlate: {find: () => null}});
  assert.equal(response("finder.video.qq.com:443").handled, true);
  assert.equal(response("wxapp.tc.qq.com", "https://channels.weixin.qq.com", "application/octet-stream", "/20302/example.mp4").handled, true);
  assert.equal(response("finder.video.qq.com", "https://mp.weixin.qq.com").handled, false);
  assert.equal(response("other.qq.com", "https://example.com").handled, false);
});

function scriptPatch(body, mode, path = "/t/wx_fed/finder/web/web-finder/res/js/renamed.js") {
  return plugin.onObservation({
    stage: "response", settings: {captureMode: mode},
    request: {method: "GET", host: "res.wx.qq.com", path, url: "https://res.wx.qq.com" + path},
    response: {statusCode: 200, body, contentType: "application/javascript"}
  }, api).patch?.body;
}

test("main player needs the current event branch and matching aliases", () => {
  const main = samples.main;
  assert.ok(scriptPatch(main, "playback").includes("window.__resdWechatPlayback.report("));
  for (const changed of [
    main.replace("expose:expose,", ""), main.replace("forward=send", "forward=other"),
    main.replace("player.value?.pause()", "other.value?.pause()"), main + main
  ]) assert.equal(scriptPatch(changed, "playback"), undefined);
  assert.equal(scriptPatch(main, "playback", "/unrelated.js"), undefined);
  assert.equal(scriptPatch(main, "detail"), undefined);
});

test("guarded player preserves pause, emit and stale player checks", () => {
  const body = hookSample("guarded-playing");
  const p = page("main", {body});
  const events = [];
  const props = {feed: feed(), active: false};
  const player = p.definition.setup(props, {emit: event => events.push(event)});
  p.video.paused = false;
  p.handlers.get("play")();
  assert.equal(p.video.paused, true);
  p.video.paused = false;
  p.handlers.get("playing")();
  props.active = true;
  p.handlers.get("play")();
  assert.equal(p.requests.length, 0);
  p.handlers.get("playing")();
  p.handlers.get("playing")();
  player.retire();
  props.feed = feed("replacement");
  p.handlers.get("playing")();
  assert.deepEqual(events, ["playing", "play", "playing", "playing"]);
  assert.equal(p.requests.length, 1);
  const payload = JSON.parse(p.requests[0].body);
  assert.equal(payload.feedId, "example-one");
  assert.equal(payload.playbackUrl, feed().videoUrl);
  assert.ok(scriptPatch(body, "full").includes("resd-wechat-playing:main"));
  assert.equal(scriptPatch(body, "detail"), undefined);
  for (const changed of [
    body.replace("el=player.value", "el=other.value"),
    body.replace("current!==old", "current!==other"),
    body.replace("forward=send", "forward=other")
  ]) assert.equal(scriptPatch(changed, "playback"), undefined);
});

test("flow detail follows the active post without waiting for playback or reporting neighbors", () => {
  const body = hookSample("flow-detail");
  const patched = scriptPatch(body, "detail");
  assert.ok(patched.includes("resd-wechat-objects"));
  assert.equal(scriptPatch(patched, "detail"), undefined);
  assert.equal(scriptPatch(body, "playback"), undefined);
  assert.equal(scriptPatch(body, "full"), undefined);
  assert.equal(scriptPatch(body.replace("watch(()=>props.feed", "other(()=>props.feed"), "detail"), undefined);
  const reports = [], watchers = [];
  const ctx = {
    location: {href: "https://channels.weixin.qq.com/web/pages/home"},
    __resdWechatSender: {send(value) { reports.push([value.event, value.feedId]); return Promise.resolve({ok: true}); }},
    component: value => value,
    watch(sources, notify, options) {
      if (!Array.isArray(sources)) return;
      const update = () => notify(sources.map(read => read()));
      watchers.push(update);
      if (options?.immediate) update();
    }
  };
  ctx.window = ctx;
  const component = vm.runInNewContext(patched + "\ndefinition", ctx);
  const make = id => ({id, videoUrl: "https://example.com/" + id, objectDesc: {
    media: [{mediaType: 4, url: "https://example.com/" + id}]}});
  const first = {active: true, feed: make("first")}, next = {active: false, feed: make("next")};
  for (const props of [first, next]) component.setup(props, {emit() {}});
  assert.deepEqual(reports, [["detail", "first"]]);
  first.active = false;
  first.feed = make("preloaded");
  next.active = true;
  watchers.forEach(update => update());
  next.feed = {id: "late"};
  watchers.forEach(update => update());
  Object.assign(next.feed, make("late"));
  watchers.forEach(update => update());
  assert.deepEqual(reports, [["detail", "first"], ["detail", "next"], ["detail", "late"]]);
});

test("detail capture observes the accepted selection in both stores", async () => {
  const body = hookSample("feed-detail") + hookSample("home-detail");
  const patched = scriptPatch(body, "detail");
  assert.equal(scriptPatch(patched, "detail"), undefined);
  assert.equal(scriptPatch(body, "playback"), undefined);
  const reports = [];
  const make = id => ({id, objectDesc: {description: id, media: [{mediaType: 4, url: "https://example.com/post.mp4"}]}});
  const ctx = {
    location: {href: "https://channels.weixin.qq.com/web/pages/feed"}, Map,
    __resdWechatSender: {send(value) { reports.push(value.feedId); return Promise.resolve({ok: true}); }},
    cache: {feedObjectCacheQueue: {get: make}}, selected: {}, Feed: class {},
    query: () => true, requested: () => "selected", getData: () => make("selected"),
    service: {finderGetCommentDetail: ({objectid}) => ({data: {object: make(objectid), related: [make("other")]}})},
    validate: reply => reply.data.object, current: {updateDetail() {}, applyDetailStatus() {}},
    activate() {}, show() {}, index: 0
  };
  ctx.window = ctx;
  vm.runInNewContext(patched, ctx);
  const store = ctx.store();
  store.checkLocalData("stale");
  store.checkStoreData("selected");
  await store.resetCommentDetail();
  await ctx.openPost("home");
  assert.deepEqual(reports, ["selected", "home"]);
});

test("the full-mode media getter is limited to the post model", () => {
  const model = 'class Post{get media(){return this.attachmentList?.[0]||this.objectDescMedia}}';
  const other = 'class Other{get media(){return this.value}}';
  assert.ok(scriptPatch(model, "full").includes('window.__resdWechatObjects.report(this,"media")'));
  assert.equal(scriptPatch(model, "detail"), undefined);
  assert.equal(scriptPatch(other, "full"), undefined);
  assert.equal(scriptPatch(model + other, "full"), undefined);
});

test("image posts use Finder's slide URLs in playback, detail and full capture", () => {
  const player = 'const definition=component({__name:"ImagePlayer",setup(p,{expose:x,emit:e}){const props=p,send=e;return()=>send("play")}});';
  const model = 'class Post{get feedImages(){return this.isImage?this.objectDesc.media.map(m=>m.url||m.thumbUrl):[]}}';
  const post = {id: "gallery", isImage: true, objectDesc: {mediaType: 2, media: [
    {url: "http://example.com/one.webp?size=large", thumbUrl: "https://example.com/small.jpg", fileSize: 600},
    null,
    {thumbUrl: "http://example.com/two.png", urlToken: "?unused", fileSize: 900}
  ]}};
  for (const mode of ["playback", "detail", "full"]) {
    const sent = [];
    const ctx = {
      location: {href: "https://channels.weixin.qq.com/web/pages/home"},
      __resdWechatSender: {send(value) { sent.push(value); return Promise.resolve({ok: true}); }},
      component: value => value, post
    };
    ctx.window = ctx;
    if (mode === "playback") {
      const definition = vm.runInNewContext(scriptPatch(player, mode) + "\ndefinition", ctx);
      const props = {active: false, feed: post};
      const play = definition.setup(props, {emit() {}});
      play();
      assert.equal(sent.length, 0);
      props.active = true;
      play();
      play();
    } else if (mode === "detail") {
      vm.runInNewContext(scriptPatch(hookSample("flow-detail"), mode), ctx);
      ctx.__resdWechatObjects.report(post, "detail");
    } else {
      const instance = vm.runInNewContext(scriptPatch(model, mode) + "\nObject.assign(new Post(),post)", ctx);
      instance.objectDesc = {...post.objectDesc, media: post.objectDesc.media.map(item => item || {})};
      assert.equal(instance.feedImages.length, 3);
    }
    assert.equal(sent.length, 1);
    const {resources} = plugin.handleWechatMessage(sent[0], api, {captureMode: mode});
    assert.deepEqual(Array.from(resources, r => r.groupKey), ["wechat:image:feed:gallery:0", "wechat:image:feed:gallery:2"]);
    assert.deepEqual(Array.from(resources, r => r.tracks[0].url), ["https://example.com/one.webp?size=large", "https://example.com/two.png"]);
    assert.deepEqual(Array.from(resources, r => r.tracks[0].size), [600, 0]);
    assert.ok(resources.every(r => r.kind === "media.image" && r.tracks[0].processors.length === 0));
    ctx.__resdWechatObjects.report({id: "live", objectDesc: {mediaType: 9, media: [{mediaType: 2, url: "https://example.com/live.jpg"}]}}, sent[0].event);
    assert.equal(sent.length, 1);
  }
  assert.equal(scriptPatch(model, "detail"), undefined);
  assert.equal(scriptPatch(model, "playback"), undefined);
});

test("the current player can be transpiled without optional chaining", () => {
  const lowered = samples.main
    .replace("player.value?.on", "var temp;(temp=player.value)==null||temp.on")
    .replace("player.value?.pause()", "(temp=player.value)==null||temp.pause()")
    .replace("chosen.value.spec?.fileFormat", "(temp=chosen.value.spec)==null?void 0:temp.fileFormat");
  const patched = scriptPatch(lowered, "playback");
  assert.ok(patched.includes('window.__resdWechatPlayback.report(props.feed,chosen.value.url,native.value,player.value)'));
  new vm.Script(patched);
});
