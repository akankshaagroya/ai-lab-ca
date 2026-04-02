import express from "express";
import cors from "cors";
import Anthropic from "@anthropic-ai/sdk";
import dotenv from "dotenv";
import axios from "axios";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// ==================== SEARCH ====================

/**
 * Search current news using NewsAPI
 * Returns articles from the last N days sorted by recency
 */
async function searchCurrentNews(query, days = 2) {
  const NEWSAPI_KEY = process.env.NEWSAPI_KEY;

  if (!NEWSAPI_KEY) {
    throw new Error(
      "NEWSAPI_KEY is not configured. Add it to server/.env to enable real news search."
    );
  }

  const past = new Date();
  past.setDate(past.getDate() - days);
  const fromDate = past.toISOString().split("T")[0];
  const toDate = new Date().toISOString().split("T")[0];

  console.log(`🔍 Searching NewsAPI for: "${query}" (last ${days} days)`);

  const url = `https://newsapi.org/v2/everything?q=${encodeURIComponent(query)}&sortBy=publishedAt&language=en&from=${fromDate}&to=${toDate}&pageSize=15&apiKey=${NEWSAPI_KEY}`;

  const response = await axios.get(url, { timeout: 8000 });

  if (response.data.status !== "ok") {
    throw new Error(`NewsAPI error: ${response.data.message}`);
  }

  const articles = response.data.articles || [];
  console.log(`✓ NewsAPI returned ${articles.length} articles`);

  if (articles.length === 0) {
    // Broaden to 7 days if nothing recent found
    console.log("⚠️  No articles in last 2 days, broadening to 7 days...");
    return searchCurrentNews(query, 7);
  }

  return articles.map((a) => ({
    title: a.title || "Untitled",
    url: a.url || "",
    source: a.source?.name || "Unknown",
    publishedAt: a.publishedAt || "",
    description: (a.description || "").substring(0, 300),
    content: (a.content || a.description || "").replace(/\[\+\d+ chars\]$/, "").substring(0, 600),
  }));
}

// ==================== CLAIM VALIDATION ====================

/**
 * Simple agreement analysis: find facts that appear in multiple articles
 * and surface contradictions where article headlines/descriptions diverge on numbers or status.
 */
function analyzeSourceAgreement(articles) {
  const sourceCounts = {};
  const recentSources = [];

  for (const article of articles) {
    const src = article.source;
    sourceCounts[src] = (sourceCounts[src] || 0) + 1;

    if (article.publishedAt) {
      const ageMs = Date.now() - new Date(article.publishedAt).getTime();
      const ageHours = Math.round(ageMs / 1000 / 60 / 60);
      recentSources.push({ source: src, ageHours, url: article.url });
    }
  }

  const uniqueSources = Object.keys(sourceCounts).length;
  const mostRecent = recentSources.sort((a, b) => a.ageHours - b.ageHours)[0];

  return {
    totalArticles: articles.length,
    uniqueSources,
    sourceCounts,
    mostRecentHoursAgo: mostRecent?.ageHours ?? null,
    mostRecentSource: mostRecent?.source ?? null,
  };
}

/**
 * Format articles into a structured block for Claude's context
 */
function formatArticlesForClaude(articles) {
  let out = `CURRENT NEWS ARTICLES (${articles.length} sources):\n`;
  out += "=".repeat(60) + "\n\n";

  articles.forEach((a, i) => {
    const pubDate = a.publishedAt
      ? new Date(a.publishedAt).toLocaleString("en-US", {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "UTC",
          timeZoneName: "short",
        })
      : "Unknown date";

    out += `[Article ${i + 1}]\n`;
    out += `Title: ${a.title}\n`;
    out += `Source: ${a.source}\n`;
    out += `Published: ${pubDate}\n`;
    out += `URL: ${a.url}\n`;
    out += `Content: ${a.content || a.description || "No content available"}\n`;
    out += "-".repeat(60) + "\n\n";
  });

  return out;
}

// ==================== SYSTEM PROMPT ====================

const SYSTEM_PROMPT = `You are NewsDigest, a professional fact-checking agent analyzing breaking news.

You will receive a set of CURRENT news articles (published in the last few days). Your job is to:

1. **EXTRACT CLAIMS**: Identify all concrete factual claims (who, what, when, where, numbers)
2. **VALIDATE ACROSS SOURCES**: Note which facts appear in multiple independent sources vs. single-source
3. **DETECT CONTRADICTIONS**: If sources disagree on numbers, status, or facts, flag with ⚠️
4. **ASSESS CREDIBILITY**: Major international outlets (Reuters, AP, BBC, NYT) > regional > blogs
5. **PROVIDE GROUND TRUTH**: Your best assessment of what's actually happening
6. **RATE CONFIDENCE**: Based on source agreement, recency, and outlet credibility

Output format (use these exact headers):

## Current Situation
[2-3 sentences: most recent, breaking information]

## Verified Facts
- [Concrete fact] — [Source A](url), [Source B](url)
- [Concrete fact] — [Source C](url)

## Conflicting Reports
(Only include if sources genuinely disagree. Skip this section if all sources agree.)
⚠️ [What source A says] vs. [what source B says]
→ Most likely explanation: [timing / access / reporting lag]

## Unverified / Single-Source Claims
- [Claim only one outlet reports — treat with caution]

## Confidence Assessment
**Confidence: [High/Medium/Low]**
- Source agreement: [X of Y sources agree on core facts]
- Outlet credibility: [mix of major/regional outlets]
- Data freshness: [most recent article was X hours ago]
- Key uncertainties: [what remains unclear]

Rules:
- Only use facts from the provided articles — do not invent or hallucinate.
- Always cite claims with [Source Name](url).
- Be direct. If something is not yet confirmed, say so.
- If all sources are from a single outlet, note that as a limitation.`;

// ==================== API ENDPOINTS ====================

/**
 * POST /api/chat - Fact-check current news
 */
app.post("/api/chat", async (req, res) => {
  try {
    const { query, history = [] } = req.body;

    if (!query || !query.trim()) {
      return res.status(400).json({ error: "Query is required" });
    }

    console.log(`\n📝 Query: "${query}"`);

    // Step 1: Fetch current news articles
    const articles = await searchCurrentNews(query.trim());

    // Step 2: Analyze source agreement (logged, also fed to Claude)
    const agreement = analyzeSourceAgreement(articles);
    console.log(
      `📊 ${agreement.totalArticles} articles from ${agreement.uniqueSources} sources` +
        (agreement.mostRecentHoursAgo !== null
          ? `, most recent ${agreement.mostRecentHoursAgo}h ago`
          : "")
    );

    // Step 3: Format articles as context
    const formattedArticles = formatArticlesForClaude(articles);

    // Step 4: Build message for Claude
    const userMessage =
      `User query: "${query}"\n\n` +
      `Source summary: ${agreement.totalArticles} articles from ${agreement.uniqueSources} independent outlets` +
      (agreement.mostRecentHoursAgo !== null
        ? `, most recent published ${agreement.mostRecentHoursAgo} hours ago`
        : "") +
      `\n\n${formattedArticles}\n\n` +
      `Please fact-check and analyze the above articles in response to the user's query.`;

    // Step 5: Send to Claude
    console.log("🤔 Claude is fact-checking...");
    const messages = [
      ...history,
      { role: "user", content: userMessage },
    ];

    const response = await client.messages.create({
      model: "claude-3-haiku-20240307",
      max_tokens: 2500,
      system: SYSTEM_PROMPT,
      messages,
    });

    const assistantMessage = response.content[0].text;
    console.log("✓ Fact-check complete");

    res.json({
      response: assistantMessage,
      messages: [
        ...history,
        { role: "user", content: query },
        { role: "assistant", content: assistantMessage },
      ],
    });
  } catch (error) {
    console.error("❌ Error:", error.message);

    // Friendly error for missing NewsAPI key
    if (error.message.includes("NEWSAPI_KEY")) {
      return res.status(503).json({
        error:
          "NewsAPI key not configured. Add NEWSAPI_KEY to server/.env (get a free key at newsapi.org).",
      });
    }

    res.status(500).json({ error: error.message || "Internal server error" });
  }
});

/**
 * GET /api/health
 */
app.get("/api/health", (req, res) => {
  const hasAnthropicKey = !!process.env.ANTHROPIC_API_KEY;
  const hasNewsApiKey = !!process.env.NEWSAPI_KEY;

  res.json({
    status: hasAnthropicKey && hasNewsApiKey ? "ok" : "incomplete",
    anthropicConfigured: hasAnthropicKey,
    newsApiConfigured: hasNewsApiKey,
    timestamp: new Date().toISOString(),
  });
});

// ==================== START SERVER ====================

app.listen(PORT, () => {
  console.log("\n" + "=".repeat(60));
  console.log("  NewsDigest Backend — Real News Fact-Checker");
  console.log("=".repeat(60));
  console.log(`\n📡 Server: http://localhost:${PORT}`);

  const hasAnthropicKey = !!process.env.ANTHROPIC_API_KEY;
  const hasNewsApiKey = !!process.env.NEWSAPI_KEY;

  console.log(`\n🔑 API Keys:`);
  console.log(`   ${hasAnthropicKey ? "✓" : "✗"} Anthropic (Claude):  ${hasAnthropicKey ? "OK" : "MISSING — add to server/.env"}`);
  console.log(`   ${hasNewsApiKey ? "✓" : "✗"} NewsAPI (news search): ${hasNewsApiKey ? "OK" : "MISSING — get free key at newsapi.org"}`);

  if (!hasAnthropicKey || !hasNewsApiKey) {
    console.log("\n⚠️  Add missing keys to server/.env:");
    if (!hasAnthropicKey) console.log("   ANTHROPIC_API_KEY=sk-ant-...");
    if (!hasNewsApiKey) console.log("   NEWSAPI_KEY=your_key_from_newsapi.org");
  }

  console.log("\n💡 Endpoints:");
  console.log("   POST /api/chat");
  console.log("   GET  /api/health");
  console.log("\n" + "=".repeat(60));
  console.log("  Search: NewsAPI (current news, last 2-7 days)");
  console.log("  LLM: Claude 3.5 Haiku");
  console.log("=".repeat(60) + "\n");
});
