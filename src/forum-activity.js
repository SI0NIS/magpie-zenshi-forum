import { createHash } from "node:crypto";
import {
  amount,
  safeError,
  shanghaiDay,
  ZenshiError,
} from "./api.js";

const MAX_DRAWS_PER_RUN = 20;
const SAFE_PRE_POST_PHASES = new Set([
  "preparing",
  "uploading",
  "uploaded",
  "prepare_failed",
]);

function cookieOf(auth) {
  return auth?.refresh ?? auth?.access;
}

function raffleOf(value) {
  return value && typeof value === "object" ? value : null;
}

function validRaffle(value) {
  return (
    value &&
    typeof value === "object" &&
    value.today &&
    typeof value.today === "object" &&
    amount(value.chancesAvailable) !== undefined
  );
}

function activeRaffle(value) {
  return String(value?.event?.status ?? "").toUpperCase() === "ACTIVE";
}

function postAccepted(post) {
  const status = String(post?.status ?? "").toUpperCase();
  return (
    typeof post?.id === "string" &&
    post.id.length > 0 &&
    (status === "APPROVED" || status === "PENDING" || Boolean(post.scheduledAt))
  );
}

function postLabel(post) {
  const status = String(post?.status ?? "").toUpperCase();
  if (status === "PENDING") return "已提交审核";
  if (post?.scheduledAt) return "已加入定时发布";
  if (status === "APPROVED") return "已发布";
  return "已提交";
}

function drawCount(value) {
  const count = amount(value);
  return count === undefined ? undefined : Math.floor(count);
}

function validDraw(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (drawCount(payload.chancesAvailable) === undefined) return false;
  const draw = payload.draw;
  return (
    draw &&
    typeof draw === "object" &&
    typeof draw.id === "string" &&
    draw.id.length > 0 &&
    amount(draw.pointsAwarded) !== undefined &&
    String(draw.status ?? "").length > 0
  );
}

function validPostId(id) {
  return /^[a-zA-Z0-9_-]{1,128}$/u.test(String(id ?? ""));
}

function addNote(notes, text) {
  if (text && !notes.includes(text)) notes.push(text);
}

function finalMessage(notes, fallback) {
  return [...(notes.length ? notes.join("；") : fallback)]
    .slice(0, 280)
    .join("");
}

export function createDailyActivity({
  api,
  store,
  news,
  now = Date.now,
}) {
  const pending = new Map();

  async function enabled(auth) {
    if (auth?.type !== "oauth" || !auth.accountId || !store?.available())
      return false;
    try {
      return await store.isEnabled(auth.accountId);
    } catch {
      return false;
    }
  }

  async function toggle(auth) {
    if (auth?.type !== "oauth" || !auth.accountId)
      throw new ZenshiError("请先完成 Zenshi 网页会话登录");
    if (!store?.available())
      throw new ZenshiError("Magpie 配置目录不可用，无法开启每日任务");
    const current = await store.isEnabled(auth.accountId);
    const next = await store.setEnabled(auth.accountId, !current);
    return {
      enabled: next,
      message: next
        ? "已为本账户开启每日 AI 快讯发帖与免费 Z币宝箱。还需在 Magpie 中打开 Zenshi 每日签到，调度时才会执行。"
        : "已为本账户关闭每日 AI 资讯发帖与自动宝箱。",
    };
  }

  async function stateUpdate(accountId, day, kind, patch) {
    try {
      return await store.update(accountId, day, kind, patch);
    } catch {
      throw new ZenshiError("无法保存每日任务状态，已停止后续外部写入");
    }
  }

  async function loadRaffle(cookie, signal) {
    const result = await api.raffle(cookie, signal);
    const raffle = raffleOf(result.raffle);
    if (!validRaffle(raffle))
      throw new ZenshiError("Zenshi 宝箱状态格式不符");
    return { raffle, cookie: result.cookie };
  }

  async function rememberArticle(auth, article, notes) {
    try {
      await store.setLastNews(auth.accountId, {
        url: article.url,
        title: article.title,
        source: article.source,
        publishedAt: article.publishedAt,
        day: shanghaiDay(now()),
      });
    } catch {
      addNote(notes, "帖子已提交，但最近资讯去重记录未保存");
    }
  }

  async function runPost({
    auth,
    cookie,
    raffle,
    day,
    signal,
    notes,
  }) {
    if (typeof raffle.today.longImagePost !== "boolean") {
      addNote(notes, "无法确认今日长帖状态，未发帖");
      return { cookie, wrote: false, retry: false };
    }
    if (raffle.today.longImagePost === true) {
      addNote(notes, "AI 资讯带图任务今日已完成");
      return { cookie, wrote: false, retry: false };
    }

    let begun;
    try {
      begun = await store.begin(auth.accountId, day, "post", {
        phase: "preparing",
        baselineDailyFirstPost: raffle.today.dailyFirstPost === true,
        baselineLongImagePost: raffle.today.longImagePost === true,
      });
    } catch (error) {
      return {
        cookie,
        wrote: false,
        retry: true,
        message: safeError(error, "无法锁定今日 AI 资讯发帖任务"),
      };
    }

    const state = begun.state;
    if (!begun.created) {
      const phase = String(state?.phase ?? "");
      if (phase === "complete") {
        addNote(notes, "AI 资讯今日已有提交记录，不重复发帖");
        return { cookie, wrote: false, retry: false };
      }
      if (phase === "uncertain" || phase === "submitting") {
        addNote(notes, "上次 AI 资讯发帖结果尚未确认，本日不重发");
        return { cookie, wrote: false, retry: true };
      }
      if (phase === "rejected") {
        addNote(notes, "上次 AI 资讯请求被 Zenshi 拒绝，本日不重发");
        return { cookie, wrote: false, retry: false };
      }
      if (!SAFE_PRE_POST_PHASES.has(phase)) {
        addNote(notes, "今日发帖状态无法确认，本日不重发");
        return { cookie, wrote: false, retry: false };
      }
    }

    let lastNews;
    try {
      lastNews = await store.lastNews(auth.accountId);
    } catch {
      lastNews = null;
    }

    const excludeUrls = new Set(
      lastNews?.url ? [lastNews.url] : [],
    );
    try {
      const recent = await store.recentNews?.();
      for (const record of Array.isArray(recent) ? recent : []) {
        if (typeof record?.url === "string" && record.url)
          excludeUrls.add(record.url);
      }
    } catch {
      // The per-account record above still prevents this account from repeating.
    }

    let prepared;
    try {
      await stateUpdate(auth.accountId, day, "post", {
        phase: "preparing",
      });
      for (let attempt = 0; attempt < 3 && !prepared; attempt += 1) {
        const candidate = await news.latest({
          signal,
          excludeUrls: [...excludeUrls],
        });
        if (
          typeof candidate?.content !== "string" ||
          [...candidate.content].length < 100 ||
          !candidate.image
        )
          throw new ZenshiError("AI 资讯正文或配图格式无效，未上传");
        const articleUrl = candidate.article?.url;
        if (typeof articleUrl !== "string" || !articleUrl)
          throw new ZenshiError("AI 资讯缺少原文链接，未上传");
        if (
          typeof store.claimNews !== "function" ||
          (await store.claimNews(day, articleUrl))
        ) {
          prepared = candidate;
          break;
        }
        excludeUrls.add(articleUrl);
      }
      if (!prepared)
        throw new ZenshiError(
          "今日可选 AI 资讯已被其他 Zenshi 账户使用，未重复发帖",
        );
      await stateUpdate(auth.accountId, day, "post", {
        phase: "uploading",
        articleUrl: prepared.article?.url,
        articleTitle: prepared.article?.title,
      });
    } catch (error) {
      await stateUpdate(auth.accountId, day, "post", {
        phase: "prepare_failed",
      }).catch(() => {});
      if (error?.signIn === "expired") throw error;
      if (signal?.aborted) throw error;
      return {
        cookie,
        wrote: false,
        retry: true,
        message: `AI 资讯未上传：${safeError(error, "无法生成今日内容")}`,
      };
    }

    let media;
    try {
      const uploaded = await api.uploadMedia(cookie, {
        ...prepared.image,
        signal,
      });
      cookie = uploaded.cookie;
      media = uploaded.media;
      await stateUpdate(auth.accountId, day, "post", {
        phase: "uploaded",
        mediaId: media.id,
      });
    } catch (error) {
      await stateUpdate(auth.accountId, day, "post", {
        phase: "prepare_failed",
      }).catch(() => {});
      if (error?.signIn === "expired") throw error;
      if (signal?.aborted) throw error;
      return {
        cookie,
        wrote: false,
        retry: true,
        message: `AI 资讯配图未上传：${safeError(error, "配图上传失败")}`,
      };
    }

    try {
      await stateUpdate(auth.accountId, day, "post", {
        phase: "submitting",
        submittedAt: now(),
        contentHash: createHash("sha256")
          .update(prepared.content)
          .digest("hex"),
      });
    } catch {
      return {
        cookie,
        wrote: false,
        retry: true,
        message: "无法保存发帖提交标记，未发出帖子请求",
      };
    }

    let post;
    try {
      const created = await api.createPost(cookie, {
        content: prepared.content,
        mediaIds: [media.id],
        board: "feed",
        signal,
      });
      cookie = created.cookie;
      post = created.post;
    } catch (error) {
      await stateUpdate(auth.accountId, day, "post", {
        phase: "uncertain",
        uncertainAt: now(),
        errorStatus: error?.status ?? 0,
      }).catch(() => {});
      if (error?.signIn === "expired") throw error;
      if (signal?.aborted) throw error;
      let reconciled = false;
      try {
        const refreshed = await loadRaffle(cookie, signal);
        cookie = refreshed.cookie;
        reconciled = refreshed.raffle.today.longImagePost === true;
      } catch {
        /* the next daily run will read the live task state */
      }
      if (reconciled) {
        await stateUpdate(auth.accountId, day, "post", {
          phase: "complete",
          reconciled: true,
          completedAt: now(),
        }).catch(() => {});
        await rememberArticle(auth, prepared.article ?? {}, notes);
        addNote(notes, "AI 资讯发帖结果已由宝箱任务回读确认");
        return { cookie, wrote: true, retry: false };
      }
      return {
        cookie,
        wrote: false,
        retry: error?.uncertain === true,
        message: `AI 资讯发帖结果未确认，本日不重发：${safeError(
          error,
          "帖子请求中断",
        )}`,
      };
    }

    if (!postAccepted(post)) {
      await stateUpdate(auth.accountId, day, "post", {
        phase: "uncertain",
        uncertainAt: now(),
        postId: typeof post?.id === "string" ? post.id : undefined,
      }).catch(() => {});
      return {
        cookie,
        wrote: false,
        retry: true,
        message: "AI 资讯已提交，但 Zenshi 未返回可确认的帖子状态；本日不重发",
      };
    }

    try {
      await stateUpdate(auth.accountId, day, "post", {
        phase: "complete",
        postId: post.id,
        postStatus: String(post.status ?? ""),
        completedAt: now(),
      });
    } catch {
      addNote(notes, "帖子已提交，但本地完成记录未保存");
    }
    await rememberArticle(auth, prepared.article ?? {}, notes);
    addNote(notes, `AI 资讯${postLabel(post)}`);

    if (validPostId(post.id)) {
      try {
        const read = await api.forumPost(cookie, post.id, { signal });
        cookie = read.cookie;
        if (!postAccepted(read.post))
          addNote(notes, "帖子回读状态待确认");
      } catch {
        addNote(notes, "帖子已提交，回读暂未成功");
      }
    }
    return {
      cookie,
      wrote: true,
      retry: false,
      awaitingPost: String(post.status ?? "").toUpperCase() === "PENDING",
    };
  }

  async function beginDraw(auth, day, raffle) {
    const begun = await store.begin(auth.accountId, day, "draw", {
      phase: "drawing",
      baselineTotalDraws: drawCount(raffle.totalDraws) ?? 0,
      baselineChances: drawCount(raffle.chancesAvailable) ?? 0,
      draws: 0,
      points: 0,
      unknownDraws: 0,
      seenDrawIds: [],
    });
    return begun;
  }

  function reconcileDrawState(state, current, notes) {
    if (state.pendingTotalDraws === undefined && state.phase !== "uncertain")
      return { waiting: false };
    const previous = drawCount(state.pendingChances);
    if (previous === undefined || current.chancesAvailable >= previous) {
      return {
        waiting: true,
        message: "上次宝箱请求结果未知；等待战报回读，本时段不重复抽取",
      };
    }
    addNote(notes, "已回读确认本账户宝箱机会减少");
    return { waiting: false };
  }

  async function runDraws({
    auth,
    cookie,
    raffle,
    day,
    signal,
    notes,
    awaitingPost,
  }) {
    let refreshed;
    try {
      refreshed = await loadRaffle(cookie, signal);
    } catch (error) {
      if (error?.signIn === "expired") throw error;
      return {
        cookie,
        drew: false,
        retry: true,
        message: `宝箱状态刷新失败：${safeError(error, "无法读取宝箱")}`,
      };
    }
    cookie = refreshed.cookie;
    raffle = refreshed.raffle;
    if (!activeRaffle(raffle)) {
      addNote(notes, "Z币宝箱当前未开放");
      return { cookie, drew: false, retry: false };
    }
    const initialChances = drawCount(raffle.chancesAvailable);
    if (initialChances === undefined) {
      return {
        cookie,
        drew: false,
        retry: true,
        message: "宝箱剩余机会无法确认",
      };
    }
    if (initialChances <= 0) {
      addNote(notes, "今日暂无可用免费宝箱机会");
      return { cookie, drew: false, retry: false };
    }

    let begun;
    try {
      begun = await beginDraw(auth, day, raffle);
    } catch (error) {
      return {
        cookie,
        drew: false,
        retry: true,
        message: safeError(error, "无法锁定今日宝箱任务"),
      };
    }
    let drawState = begun.state;
    if (!begun.created) {
      if (drawState.phase === "complete" && initialChances <= 0) {
        addNote(notes, "今日宝箱已结算，暂无新的免费机会");
        return { cookie, drew: false, retry: false };
      }
      if (drawState.phase === "failed") {
        addNote(notes, "今日宝箱已有终止记录，不重复抽取");
        return { cookie, drew: false, retry: false };
      }
      if (drawState.phase === "uncertain" || drawState.phase === "drawing") {
        const reconciled = reconcileDrawState(
          drawState,
          raffle,
          notes,
        );
        if (reconciled.waiting)
          return { cookie, drew: false, retry: true, message: reconciled.message };
        drawState = await stateUpdate(auth.accountId, day, "draw", {
          phase: "drawing",
          pendingTotalDraws: undefined,
          pendingAt: undefined,
        });
      } else if (drawState.phase === "complete") {
        drawState = await stateUpdate(auth.accountId, day, "draw", {
          phase: "drawing",
        });
      }
    }

    let remaining = drawCount(raffle.chancesAvailable) ?? 0;
    let baselineTotal =
      drawCount(drawState.baselineTotalDraws) ??
      drawCount(raffle.totalDraws) ??
      0;
    let draws = drawCount(drawState.draws) ?? 0;
    let points = amount(drawState.points) ?? 0;
    let unknownDraws = drawCount(drawState.unknownDraws) ?? 0;
    const seenDrawIds = new Set(
      Array.isArray(drawState.seenDrawIds) ? drawState.seenDrawIds : [],
    );
    let drew = false;
    let drawnThisRun = 0;
    const limit = Math.min(remaining, MAX_DRAWS_PER_RUN);
    let current = raffle;

    while (drawnThisRun < limit && remaining > 0) {
      const baseline = drawCount(current.totalDraws) ?? baselineTotal;
      try {
        drawState = await stateUpdate(auth.accountId, day, "draw", {
          phase: "drawing",
          pendingTotalDraws: baseline,
          pendingChances: remaining,
          pendingAt: now(),
        });
      } catch {
        return {
          cookie,
          drew,
          retry: true,
          message: "无法保存宝箱提交标记，未发出抽箱请求",
        };
      }

      let response;
      try {
        const drawn = await api.drawRaffle(cookie, { signal });
        cookie = drawn.cookie;
        response = drawn.result;
      } catch (error) {
        if (error?.signIn === "expired") throw error;
        if (signal?.aborted) throw error;
        let verified;
        try {
          verified = await loadRaffle(cookie, signal);
          cookie = verified.cookie;
        } catch {
          await stateUpdate(auth.accountId, day, "draw", {
            phase: "uncertain",
            uncertainAt: now(),
          }).catch(() => {});
          return {
            cookie,
            drew,
            retry: true,
            message: `宝箱请求结果未知且无法回读，本时段不重复：${safeError(
              error,
              "抽箱请求中断",
            )}`,
          };
        }
        const total = drawCount(verified.raffle.totalDraws);
        const chances = drawCount(verified.raffle.chancesAvailable);
        if (
          total === undefined ||
          total <= baseline ||
          chances === undefined ||
          chances >= remaining
        ) {
          await stateUpdate(auth.accountId, day, "draw", {
            phase: "uncertain",
            uncertainAt: now(),
          }).catch(() => {});
          return {
            cookie,
            drew,
            retry: true,
            message: "宝箱请求结果未知；战报尚未变化，本时段不重复抽取",
          };
        }
        current = verified.raffle;
        baselineTotal = total;
        remaining = drawCount(current.chancesAvailable) ?? remaining;
        draws += 1;
        drawnThisRun += 1;
        unknownDraws += 1;
        addNote(notes, "宝箱请求中断，本账户机会已减少，奖励待核对");
        drawState = await stateUpdate(auth.accountId, day, "draw", {
          phase: "drawing",
          baselineTotalDraws: total,
          draws,
          unknownDraws,
          pendingTotalDraws: undefined,
          pendingAt: undefined,
        });
        drew = true;
        break;
      }

      if (!validDraw(response)) {
        const settlement = !response?.draw && Boolean(response?.settlement);
        const refreshed = await loadRaffle(cookie, signal).catch(() => null);
        await stateUpdate(auth.accountId, day, "draw", {
          phase: "failed",
          remainingAfter: drawCount(refreshed?.raffle.chancesAvailable),
          uncertainAt: now(),
        }).catch(() => {});
        return {
          cookie,
          drew,
          retry: false,
          message: settlement
            ? "Z币宝箱仅返回结算信息，奖励未确认，今日不再抽取"
            : "宝箱响应格式不符，今日不再抽取",
        };
      }

      const draw = response.draw;
      let verified;
      try {
        verified = await loadRaffle(cookie, signal);
        cookie = verified.cookie;
      } catch {
        await stateUpdate(auth.accountId, day, "draw", {
          phase: "uncertain",
          uncertainAt: now(),
        }).catch(() => {});
        return {
          cookie,
          drew,
          retry: true,
          message: "宝箱已响应，但战报回读失败；本时段不重复抽取",
        };
      }
      current = verified.raffle;
      const ids = Array.isArray(current.recentDraws)
        ? current.recentDraws.map((row) => row?.id)
        : [];
      const total = drawCount(current.totalDraws);
      const chances = drawCount(current.chancesAvailable);
      if (
        seenDrawIds.has(draw.id) ||
        chances === undefined ||
        chances >= remaining ||
        (!ids.includes(draw.id) && (total === undefined || total <= baseline))
      ) {
        await stateUpdate(auth.accountId, day, "draw", {
          phase: "uncertain",
          uncertainAt: now(),
        }).catch(() => {});
        return {
          cookie,
          drew,
          retry: true,
          message: "宝箱结果未出现在战报中；本时段不重复抽取",
        };
      }

      draws += 1;
      drawnThisRun += 1;
      drew = true;
      seenDrawIds.add(draw.id);
      points += amount(draw.pointsAwarded) ?? 0;
      baselineTotal =
        total !== undefined && total >= baseline ? total : baseline + 1;
      remaining = drawCount(current.chancesAvailable) ?? 0;
      drawState = await stateUpdate(auth.accountId, day, "draw", {
        phase: "drawing",
        baselineTotalDraws: baselineTotal,
        pendingTotalDraws: undefined,
        pendingAt: undefined,
        lastDrawId: draw.id,
        draws,
        points,
        seenDrawIds: [...seenDrawIds].slice(-40),
      });
    }

    const finalPhase =
      remaining > 0
        ? "drawing"
        : awaitingPost === true
          ? "waiting"
          : "complete";
    await stateUpdate(auth.accountId, day, "draw", {
      phase: finalPhase,
      baselineTotalDraws: baselineTotal,
      pendingTotalDraws: undefined,
      pendingAt: undefined,
      draws,
      points,
      unknownDraws,
      seenDrawIds: [...seenDrawIds].slice(-40),
      completedAt: now(),
    });
    if (draws > 0)
      addNote(
        notes,
        unknownDraws > 0
          ? `Z币宝箱开启 ${draws} 次，确认 ${points} Z币；其中 ${unknownDraws} 次结果以账户剩余机会回读为准`
          : `Z币宝箱开启 ${draws} 次，确认获得 ${points} Z币`,
      );
    if (remaining > 0 && limit === MAX_DRAWS_PER_RUN)
      addNote(
        notes,
        `单次自动上限 ${MAX_DRAWS_PER_RUN} 次，仍有 ${remaining} 次机会`,
      );
    return {
      cookie,
      drew,
      retry: remaining > 0 || (awaitingPost === true && remaining === 0),
    };
  }

  async function runWork(auth, { signal } = {}) {
    const accountId = auth?.accountId;
    const day = shanghaiDay(now());
    let cookie = cookieOf(auth);
    const notes = [];
    let retry = false;
    let wrote = false;
    let drew = false;
    let awaitingPost = false;

    try {
      await Promise.all(["post", "draw"].map((kind) => store.read(accountId, day, kind)));
    } catch (error) {
      return {
        outcome: "failed",
        retry: false,
        message: error?.blocked
          ? "今日论坛记录损坏，已保留原件，暂停发帖和抽箱；明日使用新记录"
          : "无法检查今日论坛记录，已暂停发帖和抽箱",
      };
    }

    let initial;
    try {
      initial = await loadRaffle(cookie, signal);
      cookie = initial.cookie;
    } catch (error) {
      if (error?.signIn === "expired") throw error;
      return {
        outcome: "failed",
        retry: true,
        message: `每日任务未执行：${safeError(error, "无法读取宝箱状态")}`,
      };
    }

    const post = await runPost({
      auth,
      cookie,
      raffle: initial.raffle,
      day,
      signal,
      notes,
    });
    cookie = post.cookie;
    wrote = post.wrote === true;
    retry = post.retry === true;
    awaitingPost = post.awaitingPost === true;
    if (post.message) {
      addNote(notes, post.message);
      if (post.retry === false) retry = false;
    }

    const draws = await runDraws({
      auth,
      cookie,
      raffle: initial.raffle,
      day,
      signal,
      notes,
      awaitingPost,
    });
    cookie = draws.cookie;
    drew = draws.drew === true;
    retry = retry || draws.retry === true;
    if (draws.message) addNote(notes, draws.message);

    if (retry)
      return {
        outcome: "failed",
        retry: true,
        message: finalMessage(notes, "每日任务将在下次调度继续核对"),
      };
    return {
      outcome: wrote || drew ? "claimed" : "done",
      retry: false,
      message: finalMessage(notes, "今日 AI 资讯与宝箱任务已完成"),
    };
  }

  return {
    available: () => Boolean(store?.available()),
    enabled,
    toggle,

    run(auth, options) {
      if (auth?.type !== "oauth" || !auth.accountId)
        return Promise.resolve({
          outcome: "inactive",
          retry: false,
          message: "仅网页会话账户可执行每日论坛任务",
        });
      return enabled(auth).then((on) => {
        if (!on)
          return {
            outcome: "inactive",
            retry: false,
            message: "",
          };
        if (pending.has(auth.accountId)) return pending.get(auth.accountId);
        const task = runWork(auth, options).finally(() =>
          pending.delete(auth.accountId),
        );
        pending.set(auth.accountId, task);
        return task;
      });
    },
  };
}
