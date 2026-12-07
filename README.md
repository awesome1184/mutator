# MUTATOR

**One board. Changing rules. Find the route.**

MUTATOR is a daily grid puzzle. Guide the Courier across a 7×7 board, collect both energy cells, and reach the exit. The catch is that the board's rules change every day: gravity may pull you sideways, portals may move you across the plate, ice may keep you sliding, or a pursuer may follow your steps.

[Open MUTATOR on Devvit](https://developers.reddit.com/apps/mutator-daily) · [Source code](https://github.com/awesome1184/mutator)

## How to play

Your goal is always the same:

1. Move the Courier around the board.
2. Collect both yellow energy cells.
3. Reach the exit. It stays locked until both cells are collected.

You can move by tapping a neighboring space, swiping across the board, or using the on-screen direction pad. On a keyboard, use **arrow keys** or **WASD**.

Every valid move advances the whole board. That means mutations can move you, shift obstacles, change hazards, or alter the route after your turn.

## Read the board before moving

The mutation labels explain the special rules for the day. The forecast and move previews show what is about to happen, including forced movement and where a move is expected to leave you. Check them before committing to a route: a move that looks safe now may not be safe after the world takes its turn.

A few examples:

- **Gravity** pulls you in a direction that can change.
- **Portals** move you to a paired location.
- **Ice** carries you until something stops you.
- **Conveyors** push you along their arrows.
- **Keys and locks** make you choose which blocked route to open.
- **Pursuer** moves toward you after each turn.

Those are only examples. The full mutation rules are available in the game's rules sheet.

## Controls

| Action | Control |
| --- | --- |
| Move | Tap a neighboring space, swipe, direction pad, arrow keys, or WASD |
| Wait one turn | Hold button or Space |
| Undo | Z or Undo button |
| Restart | R or Restart button |

Waiting is still a turn: the rest of the board continues to move. A move that would take you nowhere is refused and does not cost a turn. Undo and Restart are free, but their use is recorded for the daily ranking.

## The daily schedule

The puzzle changes every day, and the week builds in difficulty:

- **Monday:** Warm-up, with one mutation.
- **Tuesday:** Standard, with two mutations.
- **Wednesday and Thursday:** Tricky, with two mutations.
- **Friday:** Hard, with two mutations.
- **Saturday:** Expert, with two mutations.
- **Sunday:** Anomaly, with three mutations.

One mutation slot is chosen by the community vote from the previous day. The other slot or slots follow the daily rotation. Mutations are designed to interact, so the challenge is often about understanding how two rules affect each other.

## Par, scores, and streaks

**Par** is the fewest moves needed to solve that exact board. It is calculated by a solver, not guessed from a difficulty label.

Your first successful solve of the daily puzzle is the one that counts for the leaderboard. Rankings compare move count first, then fewer undos and restarts, then who finished first. The game checks your submitted route on the server before accepting the result.

You can view the daily scores and your streak, and choose whether to show your streak as Reddit user flair. After solving, you can vote for one of the mutations that may appear in tomorrow's puzzle.

## Share your route

You can share a compact result in the Reddit thread. The route is hidden behind a spoiler so other players can compare scores without having the solution revealed immediately. You can also watch a par route after finishing.

## Past puzzles and Infinite Mode

The archive lets you replay earlier daily puzzles. Archived puzzles keep their own results, but playing them does not extend your current streak.

**Infinite Mode** generates extra puzzles for practice. These runs are unranked and do not change daily scores, votes, or streaks.

## A good first move

Take a moment to read both mutation labels and look at the forecast. The fastest-looking route is not always the safest one once the board starts moving.
