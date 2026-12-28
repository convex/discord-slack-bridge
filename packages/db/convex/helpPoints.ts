import { TableAggregate } from "@convex-dev/aggregate";
import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import { DataModel } from "./_generated/dataModel";
import { internalMutation, MutationCtx } from "./_generated/server";
import { apiMutation, apiQuery } from "./apiFunctions";
import { limitPerPerson } from "./limits";
import { loadMessage } from "./moderation";

export const SMALLEST_POINT = 0.1;

const ranks = new TableAggregate<{
  Key: number;
  DataModel: DataModel;
  TableName: "helpers";
}>(components.helperRanks, { sortKey: (helper) => -helper.points });

const alreadyGiven = (ctx: MutationCtx, discordMessageId: string) =>
  ctx.db
    .query("helpPoints")
    .withIndex("by_discordMessageId", (q) =>
      q.eq("discordMessageId", discordMessageId),
    )
    .first();

const addPoint = async (
  ctx: MutationCtx,
  args: { discordUserId: string; discordMessageId: string; givenBy: string },
) => {
  await ctx.db.insert("helpPoints", args);
  const helper = await ctx.db
    .query("helpers")
    .withIndex("by_discordUserId", (q) =>
      q.eq("discordUserId", args.discordUserId),
    )
    .unique();
  if (helper) {
    const points = helper.points + 1;
    await ctx.db.patch("helpers", helper._id, { points });
    await ranks.replace(ctx, helper, { ...helper, points });
    return points;
  }
  const id = await ctx.db.insert("helpers", {
    discordUserId: args.discordUserId,
    points: 1,
  });
  const created = await ctx.db.get("helpers", id);
  if (created) await ranks.insert(ctx, created);
  return 1;
};

export const giveAutomatically = internalMutation({
  args: { messageId: v.id("messages") },
  returns: v.null(),
  handler: async (ctx, { messageId }) => {
    const found = await loadMessage(ctx, messageId);
    if (!found || (await alreadyGiven(ctx, found.message.id))) return null;
    await addPoint(ctx, {
      discordUserId: found.author.id,
      discordMessageId: found.message.id,
      givenBy: "auto",
    });
    return null;
  },
});

export const give = apiMutation({
  args: {
    discordUserId: v.string(),
    discordMessageId: v.string(),
    givenBy: v.string(),
  },
  returns: v.number(),
  handler: async (ctx, args) => {
    if (args.discordUserId === args.givenBy) {
      throw new ConvexError("You can't give yourself a helper point.");
    }
    if (await alreadyGiven(ctx, args.discordMessageId)) {
      throw new ConvexError("That message already got a helper point.");
    }
    const limit = await limitPerPerson(
      ctx,
      "helpedCredit",
      `${args.givenBy}:${args.discordUserId}`,
    );
    if (!limit.ok) {
      throw new ConvexError("You already gave them a point today.");
    }
    return await addPoint(ctx, args);
  },
});

export const decay = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    startedAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { cursor, startedAt = Date.now() }) => {
    const page = await ctx.db
      .query("helpers")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", startedAt))
      .paginate({ numItems: 200, cursor: cursor ?? null });
    for (const helper of page.page) {
      const points = helper.points / 2;
      if (points < SMALLEST_POINT) {
        await ctx.db.delete("helpers", helper._id);
        await ranks.delete(ctx, helper);
      } else {
        await ctx.db.patch("helpers", helper._id, { points });
        await ranks.replace(ctx, helper, { ...helper, points });
      }
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.helpPoints.decay, {
        cursor: page.continueCursor,
        startedAt,
      });
    }
    return null;
  },
});

export const leaderboard = apiQuery({
  args: {
    limit: v.optional(v.number()),
    discordUserId: v.optional(v.string()),
  },
  returns: v.object({
    helpers: v.number(),
    rows: v.array(
      v.object({
        discordUserId: v.string(),
        points: v.number(),
        rank: v.number(),
      }),
    ),
  }),
  handler: async (ctx, { limit, discordUserId }) => {
    const helpers = await ranks.count(ctx);
    const rankOf = async (points: number) =>
      1 +
      (await ranks.count(ctx, {
        bounds: { upper: { key: -points, inclusive: false } },
      }));
    if (discordUserId) {
      const helper = await ctx.db
        .query("helpers")
        .withIndex("by_discordUserId", (q) =>
          q.eq("discordUserId", discordUserId),
        )
        .unique();
      return {
        helpers,
        rows: helper
          ? [
              {
                discordUserId,
                points: helper.points,
                rank: await rankOf(helper.points),
              },
            ]
          : [],
      };
    }
    const n = Math.min(Math.max(Math.floor(limit ?? 15), 1), 25);
    const { page } = await ranks.paginate(ctx, { pageSize: n });
    const rows = [];
    for (const item of page) {
      const helper = await ctx.db.get("helpers", item.id);
      if (!helper) continue;
      rows.push({
        discordUserId: helper.discordUserId,
        points: helper.points,
        rank: await rankOf(helper.points),
      });
    }
    return { helpers, rows };
  },
});
