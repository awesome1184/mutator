import { randomUUID } from 'node:crypto';
import { context, reddit } from '@devvit/web/server';
import { addDays, padNumber, todayKey, weekdayName } from '../shared/engine/date.ts';
import { TIERS } from '../shared/engine/schedule.ts';
import { mutationTitle } from '../shared/scoring.ts';
import {
  loadPuzzle,
  postFor,
  recapText,
  recordPost,
  recordStickyComment,
  stickyCommentFor,
  type Env
} from '../shared/service.ts';

export type DailyPost = { postId: string; url: string; created: boolean };

function postUrl(postId: string): string {
  const id = postId.replace(/^t3_/, '');
  return `https://www.reddit.com/r/${context.subredditName}/comments/${id}`;
}

async function ensureShareThread(env: Env, date: string, postId: string): Promise<void> {
  if (await stickyCommentFor(env.kv, date)) return;
  const recap = await recapText(env, addDays(date, -1));
  const text = recap
    ? `${recap}\n\n---\n\nReply to this pinned comment to share your route and result. Keep routes behind spoilers.`
    : 'Reply to this pinned comment to share your route and result. Keep routes behind spoilers.';
  const comment = await reddit.submitComment({ id: postId as `t3_${string}`, text });
  await comment.distinguish(true);
  await recordStickyComment(env.kv, date, comment.id);
}

/** Creates today's post and its pinned score-sharing thread once. */
export async function ensureDailyPost(env: Env, date = todayKey(env.now())): Promise<DailyPost> {
  const lockKey = `lock:daily-post:${date}`;
  const token = randomUUID();
  await env.kv.set(lockKey, token, { nx: true, exMs: 60_000 });
  // Devvit's SET+NX response is not a reliable ownership indicator; read the
  // unique token back to establish that this invocation owns the lease.
  const ownsLock = (await env.kv.get(lockKey)) === token;

  if (!ownsLock) {
    for (let i = 0; i < 24; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const existing = await postFor(env.kv, date);
      if (existing && await stickyCommentFor(env.kv, date)) {
        return { postId: existing, url: postUrl(existing), created: false };
      }
    }
    throw new Error('Daily MUTATOR post creation is already in progress. Retry shortly.');
  }

  try {
    let postId = await postFor(env.kv, date);
    let created = false;
    if (!postId) {
      const puzzle = await loadPuzzle(env, date);
      const tier = TIERS[puzzle.weekday];
      const title = `MUTATOR #${padNumber(puzzle.number)}: ${mutationTitle(puzzle.mutations)} (${weekdayName(date)}, ${tier?.label.toLowerCase() ?? 'daily'})`;
      const post = await reddit.submitCustomPost({
        subredditName: context.subredditName,
        title,
        entry: 'default',
        postData: { date },
        textFallback: {
          text: `Today's MUTATOR puzzle: ${mutationTitle(puzzle.mutations)}. Par is ${puzzle.par} moves. Open this post on new Reddit or in the app to play.`
        }
      });
      postId = post.id;
      created = true;
      await recordPost(env.kv, date, postId);
      try {
        const yesterday = await postFor(env.kv, addDays(date, -1));
        if (yesterday) await (await reddit.getPostById(yesterday as `t3_${string}`)).unsticky();
        await post.sticky(1);
      } catch (err) {
        console.log(`MUTATOR: could not pin post: ${String(err)}`);
      }
    }

    try {
      await ensureShareThread(env, date, postId);
    } catch (err) {
      // Sharing remains disabled until the app has a confirmed pinned parent.
      console.log(`MUTATOR: could not create pinned score thread: ${String(err)}`);
    }
    return { postId, url: postUrl(postId), created };
  } finally {
    if ((await env.kv.get(lockKey)) === token) await env.kv.del(lockKey);
  }
}
