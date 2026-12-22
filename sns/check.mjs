// 올리기 전 검사: node sns/check.mjs
import { loadPosts, problems } from './rules.mjs';

const posts = loadPosts(new URL('./posts', import.meta.url).pathname);
let bad = 0;
for (const p of posts) {
  const list = problems(p);
  bad += list.length;
  console.log(`${p.at} ${p.id} 사진 ${p.images.length}장 ${list.length ? list.join(' / ') : '통과'}`);
}
process.exitCode = bad ? 1 : 0;
