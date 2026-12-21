let tokenCache = { token: "", expiresAt: 0 };

function ensureConfigured(config) {
  if (!config.redditClientId || !config.redditClientSecret || !config.redditUsername || !config.redditPassword) {
    throw new Error("Reddit не настроен (REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET, REDDIT_USERNAME, REDDIT_PASSWORD)");
  }
}

async function redditToken(config) {
  ensureConfigured(config);
  if (tokenCache.token && Date.now() < tokenCache.expiresAt) return tokenCache.token;

  const basic = Buffer.from(`${config.redditClientId}:${config.redditClientSecret}`).toString("base64");
  const response = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": config.redditUserAgent,
    },
    body: new URLSearchParams({
      grant_type: "password",
      username: config.redditUsername,
      password: config.redditPassword,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error(`Reddit auth: ${data.error || `HTTP ${response.status}`}`);
  }
  tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + Math.max(data.expires_in - 60, 60) * 1000,
  };
  return tokenCache.token;
}

export async function postToReddit(config, subreddit, title, text) {
  const token = await redditToken(config);
  const response = await fetch("https://oauth.reddit.com/api/submit", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": config.redditUserAgent,
    },
    body: new URLSearchParams({
      api_type: "json",
      kind: "self",
      sr: subreddit,
      title,
      text,
    }),
  });
  const data = await response.json().catch(() => ({}));
  const errors = data?.json?.errors || [];
  if (!response.ok || errors.length > 0) {
    const detail = errors.map((entry) => entry.join(" ")).join("; ");
    throw new Error(`Reddit: ${detail || `HTTP ${response.status}`}`);
  }
  return data?.json?.data?.url || `https://reddit.com/r/${subreddit}`;
}
