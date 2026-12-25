import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const HOLD_WORDS = ['제사', '1위', '최초', '전부 바로', '100% '];

/** sns/posts/<이름>/post.json 을 읽는다. 형식: { at, source[], instagram:{caption}, threads:{text, images?}, ai? }
 *  영상 글은 video.mp4와 표지 cover.jpg를 넣는다. AI로 만든 영상·사진이면 ai: true (두 곳 모두 AI 표시가 붙음). */
export function loadPosts(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, 'post.json')))
    .map((d) => ({
      id: d.name,
      images: readdirSync(join(dir, d.name)).filter((f) => f.endsWith('.jpg') && f !== 'cover.jpg').sort(),
      video: existsSync(join(dir, d.name, 'video.mp4')),
      cover: existsSync(join(dir, d.name, 'cover.jpg')),
      ...JSON.parse(readFileSync(join(dir, d.name, 'post.json'), 'utf8')),
    }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** 올리면 안 되는 이유를 모두 돌려준다. 비어 있으면 통과. */
export function problems(post) {
  const out = [];
  const ig = post.instagram?.caption ?? '';
  const th = post.threads?.text ?? '';
  if (Number.isNaN(Date.parse(post.at ?? '')) || !/[+Z]/.test(post.at?.slice(10) ?? '')) out.push('at에 시간대가 있는 게시 시각이 필요함');
  if (!Array.isArray(post.source) || post.source.length === 0) out.push('소재 근거(source)가 없음');
  if (!post.instagram && !post.threads) out.push('올릴 곳이 없음');
  if (post.instagram) {
    if (!ig.trim()) out.push('인스타 캡션이 비어 있음');
    if (ig.length > 2200) out.push('인스타 캡션이 2,200자를 넘음');
    if ((ig.match(/#[^\s#]+/g) ?? []).length > 5) out.push('해시태그가 5개를 넘음');
    if (!post.video && (post.images.length < 1 || post.images.length > 10)) out.push('인스타 사진은 1~10장');
  }
  if (post.video && !post.cover) out.push('영상 표지(cover.jpg)가 없음');
  if (post.video && typeof post.ai !== 'boolean') out.push('영상은 AI 제작 여부(ai: true/false)를 적어야 함');
  // 사진 작가의 Unsplash 아이디 앞에 @를 붙이면 인스타의 다른 사람이 언급된다.
  if (/사진:.*@/.test(ig)) out.push('사진 출처에 @를 쓰면 다른 사람이 언급됨');
  if (post.threads && (!th.trim() || th.length > 500)) out.push('스레드 글은 1~500자');
  for (const w of HOLD_WORDS) if (`${ig}\n${th}`.includes(w)) out.push(`확인이 필요한 표현: ${w.trim()}`);
  return out;
}

/** 지금 올릴 글: 시각이 지났고, 12시간 안이고, 아직 다 안 올린 것 중 가장 이른 하나. */
export function dueOf(posts, state, now) {
  return posts.find((p) => {
    const t = Date.parse(p.at);
    const done = state.posts[p.id] ?? {};
    const left = (p.instagram && !done.instagram) || (p.threads && !done.threads);
    return left && t <= now && now - t < 12 * 3600e3;
  });
}
