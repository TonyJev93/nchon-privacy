import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dueOf, loadPosts, problems } from './rules.mjs';

const DIR = new URL('.', import.meta.url).pathname;
const STATE = `${DIR}state.json`;
const VAULT = `${DIR}tokens.enc.json`;
const USERNAME = 'nchon.app';
const { IG_TOKEN, THREADS_TOKEN, IMAGE_BASE } = process.env;

const API = {
  // 새 메타 앱은 통합 로그인만 되고, 여기서 받은 인스타 토큰은 만료되지 않아 갱신하지 않는다.
  instagram: { base: 'https://graph.facebook.com', v: 'v26.0', user: '17841460944890328', secret: IG_TOKEN },
  threads: { base: 'https://graph.threads.net', v: 'v1.0', user: 'me', secret: THREADS_TOKEN, refresh: 'refresh_access_token?grant_type=th_refresh_token' },
};

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { posts: {}, runs: [] };
const vault = existsSync(VAULT) ? JSON.parse(readFileSync(VAULT, 'utf8')) : {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 새로 받은 토큰은 처음 발급받은 토큰을 열쇠로 잠가 저장한다. 저장소가 공개라서 원문은 절대 남기지 않는다.
const keyOf = (secret) => createHash('sha256').update(secret).digest();
function seal(text, secret) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keyOf(secret), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}
function open(sealed, secret) {
  const [iv, tag, data] = sealed.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = createDecipheriv('aes-256-gcm', keyOf(secret), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

// 메타 오류 문구에는 토큰이 그대로 섞여 나올 수 있고 결과 파일은 공개되므로, 길게 이어진 문자열은 지운다.
const redact = (text) => text.replace(/[A-Za-z0-9_-]{24,}/g, '(가림)');

async function call(url, params) {
  const res = await fetch(url, params ? { method: 'POST', body: new URLSearchParams(params) } : undefined);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(`${res.status} ${redact(body.error?.message ?? '알 수 없는 오류')}`);
  return body;
}

async function tokenFor(name) {
  const { base, secret, refresh } = API[name];
  if (!secret) throw new Error('연결 토큰이 없음');
  if (!refresh) return secret;
  const saved = vault[name];
  let token = secret;
  // 비밀값을 새로 넣었으면 예전 열쇠로 잠근 토큰은 열리지 않으므로 새 값을 쓴다.
  try { if (saved) token = open(saved.sealed, secret); } catch { delete vault[name]; }
  if (!vault[name] || Date.now() - Date.parse(vault[name].at) > 7 * 86400e3) {
    try {
      const r = await call(`${base}/${refresh}&access_token=${encodeURIComponent(token)}`);
      token = r.access_token;
      vault[name] = { at: new Date().toISOString(), sealed: seal(token, secret) };
      writeFileSync(VAULT, `${JSON.stringify(vault, null, 2)}\n`);
    } catch (e) {
      // 발급 후 24시간이 안 된 토큰은 갱신되지 않는다. 지금 토큰으로 계속하고 다음 실행에서 다시 갱신한다.
      console.log(`${name} 토큰 갱신 미룸: ${e.message}`);
    }
  }
  return token;
}

async function waitReady(url, field, tries = 20) {
  for (let i = 0; i < tries; i++) {
    const s = (await call(url))[field];
    if (s === 'FINISHED') return;
    if (s === 'ERROR' || s === 'EXPIRED') throw new Error(`사진·영상 처리 실패: ${s}`);
    await sleep(5000);
  }
  throw new Error('사진·영상 처리 시간이 너무 오래 걸림');
}

async function connect(name) {
  const { base, v, user } = API[name];
  const token = await tokenFor(name);
  const root = `${base}/${v}`;
  const auth = `access_token=${encodeURIComponent(token)}`;
  const me = await call(`${root}/${user}?fields=id,username&${auth}`);
  if (me.username !== USERNAME) throw new Error('연결된 계정이 nchon.app이 아님');
  return { user, token, root, auth };
}

// 영상을 올릴 준비만 한다. 이것만으로는 공개되지 않고, 안 쓰면 24시간 뒤 메타에서 사라진다.
async function prepareVideo(name, post, { user, token, root, auth }) {
  const isIg = name === 'instagram';
  const file = (f) => `${IMAGE_BASE}/${post.id}/${f}`;
  const params = isIg
    ? { media_type: 'REELS', video_url: file('video.mp4'), cover_url: file('cover.jpg'), share_to_feed: 'true', caption: post.instagram.caption }
    : { media_type: 'VIDEO', video_url: file('video.mp4'), text: post.threads.text };
  // AI 표시는 이 단계에서만 붙일 수 있고, 올린 뒤에는 못 붙인다.
  if (post.ai) params[isIg ? 'is_ai_generated' : 'is_made_with_ai'] = 'true';
  const box = await call(`${root}/${user}/${isIg ? 'media' : 'threads'}`, { ...params, access_token: token });
  const field = isIg ? 'status_code' : 'status';
  await waitReady(`${root}/${box.id}?fields=${field}&${auth}`, field, 60);
  return box;
}

async function publish(name, post) {
  const isIg = name === 'instagram';
  const { user, token, root, auth } = await connect(name);

  const text = isIg ? post.instagram.caption : post.threads.text;
  const textKey = isIg ? 'caption' : 'text';
  const list = isIg ? 'media' : 'threads';
  const recent = await call(`${root}/${user}/${list}?fields=id,${textKey},permalink&limit=10&${auth}`);
  const same = recent.data?.find((m) => (m[textKey] ?? '').trim() === text.trim());
  if (same) return { id: same.id, url: same.permalink, at: new Date().toISOString(), note: '이미 올라가 있어 건너뜀' };

  const images = (isIg ? post.images : post.threads.images ?? []).map((f) => `${IMAGE_BASE}/${post.id}/${f}`);
  const create = (p) => call(`${root}/${user}/${list}`, { ...p, access_token: token });
  const ready = (id) => waitReady(`${root}/${id}?fields=${isIg ? 'status_code' : 'status'}&${auth}`, isIg ? 'status_code' : 'status');
  const kind = isIg ? {} : { media_type: 'IMAGE' };

  let box;
  if (post.video) box = await prepareVideo(name, post, { user, token, root, auth });
  else if (images.length === 0) box = await create({ media_type: 'TEXT', text });
  else if (images.length === 1) box = await create({ ...kind, image_url: images[0], [textKey]: text });
  else {
    const children = [];
    for (const image_url of images) children.push((await create({ ...kind, image_url, is_carousel_item: 'true' })).id);
    for (const id of children) await ready(id);
    box = await create({ media_type: 'CAROUSEL', children: children.join(','), [textKey]: text });
  }
  if (!post.video) await ready(box.id);
  const done = await call(`${root}/${user}/${isIg ? 'media_publish' : 'threads_publish'}`, { creation_id: box.id, access_token: token });
  const info = await call(`${root}/${done.id}?fields=permalink&${auth}`).catch(() => ({}));
  const out = { id: done.id, url: info.permalink, at: new Date().toISOString() };
  if (isIg && post.ai) out.ai = (await call(`${root}/${done.id}?fields=is_ai_generated&${auth}`).catch(() => ({}))).is_ai_generated ?? '확인 못 함';
  return out;
}

const posts = loadPosts(`${DIR}posts`);
const post = dueOf(posts, state, Date.now());
const run = { at: new Date().toISOString(), post: post?.id ?? null };
let failed = false;
if (!post) {
  console.log('지금 올릴 글이 없음');
  // 앞으로 올릴 영상은 메타가 받아 주는지 미리 한 번 시험한다(공개되지 않음).
  for (const p of posts.filter((x) => x.video && Date.parse(x.at) > Date.now() && !state.videoCheck?.[x.id])) {
    const result = { at: new Date().toISOString() };
    for (const name of ['instagram', 'threads']) {
      if (!p[name]) continue;
      try {
        await prepareVideo(name, p, await connect(name));
        result[name] = '통과';
      } catch (e) {
        result[name] = e.message;
      }
    }
    state.videoCheck = { ...state.videoCheck, [p.id]: result };
    writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`);
    console.log(p.id, JSON.stringify(result));
  }
  // 손으로 실행했을 때는 글을 올리지 않고 연결만 확인해 남긴다.
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    state.check = { at: run.at };
    for (const name of ['instagram', 'threads']) {
      try {
        await connect(name);
        state.check[name] = '연결됨';
      } catch (e) {
        state.check[name] = e.message;
        failed = true;
      }
    }
    writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`);
    console.log(JSON.stringify(state.check));
  }
} else {
  const bad = problems(post);
  if (bad.length) {
    run.error = bad.join(' / ');
    failed = true;
  } else {
    state.posts[post.id] ??= {};
    for (const name of ['instagram', 'threads']) {
      if (!post[name] || state.posts[post.id][name]) continue;
      try {
        // 메타가 잠깐 오류를 낼 때가 있어 한 번 더 시도한다. 이미 올라간 글은 publish가 찾아서 건너뛴다.
        state.posts[post.id][name] = await publish(name, post).catch(async (e) => {
          console.log(`${name} 다시 시도: ${e.message}`);
          await sleep(30000);
          return publish(name, post);
        });
        console.log(`${name} 게시: ${state.posts[post.id][name].url}`);
      } catch (e) {
        run[name] = e.message;
        failed = true;
      }
    }
  }
}
if (post) {
  state.runs = [...state.runs, run].slice(-60);
  writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`);
}
if (failed) {
  console.error(JSON.stringify(run));
  process.exitCode = 1;
}
