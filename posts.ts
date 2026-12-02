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

/** Ensures the post has a stickied app comment where players reply with scores. */
export async function ensureStickyThreadComment(env: Env, date: string, postId: `t3_${string}`): Promise<string> {
  const existing = await stickyCommentFor(env.kv, date);
  if (existing) return existing;

  const lockKey = `lock:sticky-comment:${date}`;
  const locked = await env.kv.set(lockKey, '1', { nx: true, exMs: 30_000 });
  if (!locked) {
    for (let i = 0; i < 12; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const ready = await stickyCommentFor(env.kv, date);
      if (ready) return ready;
    }
    throw new Error(`Sticky comment creation already in progress for ${date}`);
  }

  try {
    const raced = await stickyCommentFor(env.kv, date);
    if (raced) return raced;

    const recap = await recapText(env, addDays(date, -1));
    const threadText = recap
      ? `${recap}\n\n---\n\nReply to this stickied comment to share your route and results (keep routes behind spoilers).`
      : 'Reply to this stickied comment to share your route and results (keep routes behind spoilers).';
    const comment = await reddit.submitComment({ id: postId, text: threadText });
    await comment.distinguish(true);
    await recordStickyComment(env.kv, date, comment.id);
    return comment.id;
  } finally {
    await env.kv.del(lockKey);
  }
}

/** Creates today's post once (idempotent), pins it, and leaves a recap of yesterday. */
export async function ensureDailyPost(env: Env, date = todayKey(env.now())): Promise<DailyPost> {
  const existing = await postFor(env.kv, date);
  if (existing) return { postId: existing, url: postUrl(existing), created: false };

  const lockKey = `lock:daily-post:${date}`;
  const locked = await env.kv.set(lockKey, '1', { nx: true, exMs: 60_000 });
  if (!locked) {
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const winner = await postFor(env.kv, date);
      if (winner) return { postId: winner, url: postUrl(winner), created: false };
    }
    throw new Error(`Daily post creation lock was not acquired for ${date}`);
  }

  try {
    const raced = await postFor(env.kv, date);
    if (raced) return { postId: raced, url: postUrl(raced), created: false };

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
    await recordPost(env.kv, date, post.id);

    // Pin the new day, unpin yesterday's.
    try {
      const yesterday = await postFor(env.kv, addDays(date, -1));
      if (yesterday) await (await reddit.getPostById(yesterday as `t3_${string}`)).unsticky();
      await post.sticky(1);
    } catch (err) {
      console.log(`MUTATOR: could not pin post: ${String(err)}`);
    }

    try {
      await ensureStickyThreadComment(env, date, post.id);
    } catch (err) {
      console.log(`MUTATOR: could not post stickied recap comment: ${String(err)}`);
    }

    return { postId: post.id, url: postUrl(post.id), created: true };
  } finally {
    await env.kv.del(lockKey);
  }
}
