const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
require("dotenv").config();
const OpenAI = require("openai");

const app = express();
app.use(cors());
app.use(express.json());

app.use("/files", express.static(path.join(__dirname, "files")));

app.get("/documents/:concours/:category", (req, res) => {
  const { concours, category } = req.params;
  const dir = path.join(__dirname, "files", concours, category);
  if (!fs.existsSync(dir)) return res.json({ documents: [] });
  const filenames = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".pdf"));
  const documents = filenames.map((filename) => ({
    title: filename.replace(/\.pdf$/i, "").replace(/[_-]/g, " "),
    url: `/files/${concours}/${category}/${encodeURIComponent(filename)}`,
  }));
  res.json({ documents });
});

app.get("/privacy", (req, res) => {
  res.sendFile(__dirname + "/privacy.html");
});

const groq = new OpenAI({
  apiKey: process.env.GROQ_API_key,
  baseURL: "https://api.groq.com/openai/v1",
});

const FIELD_LABELS = {
  presentation: "Présentation",
  conditions: "Conditions d'accès",
  programme: "Programme des épreuves",
  conseils: "Conseils de préparation",
};

function fieldFilePath(concours, field) {
  const dir = path.join(__dirname, "data", concours);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${field}.json`);
}

// Appelle directement l'API REST de Tavily (pas besoin du package @tavily/core)
async function tavilySearch(query) {
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.TAVILY_API_key}`,
    },
    body: JSON.stringify({ query, max_results: 5, search_depth: "basic" }),
  });
  if (!response.ok) throw new Error(`Tavily a répondu ${response.status}`);
  return response.json();
}

app.get("/field/:concours/:field", (req, res) => {
  const { concours, field } = req.params;
  const file = fieldFilePath(concours, field);
  if (!fs.existsSync(file)) return res.json({ content: null, updatedAt: null });
  res.json(JSON.parse(fs.readFileSync(file, "utf8")));
});

app.post("/field/:concours/:field", async (req, res) => {
  try {
    const { concours, field } = req.params;
    const label = FIELD_LABELS[field];
    if (!label) return res.status(400).json({ error: "Champ inconnu" });

    const query = `${concours.toUpperCase()} concours ${label} conditions programme épreuves Afrique`;
    const searchResult = await tavilySearch(query);
    const sources = (searchResult.results || [])
      .map((r, i) => `Source ${i + 1} (${r.url}) :\n${r.content}`)
      .join("\n\n");

    const systemPrompt =
      `Tu rédiges la section "${label}" de la fiche du concours ${concours.toUpperCase()} pour l'application CAP CONCOURS. ` +
      `Base-toi UNIQUEMENT sur les sources fournies ci-dessous. Si les sources ne donnent pas assez d'information fiable, ` +
      `dis-le clairement plutôt que d'inventer. Réponds en français, en 150 mots maximum, sans préambule, directement le contenu de la section. ` +
      `Cite la source (nom du site) pour toute information précise (date, montant, condition).\n\nSOURCES:\n${sources}`;

    const completion = await groq.chat.completions.create({
      model: "openai/gpt-oss-120b",
      max_tokens: 500,
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content: `Rédige la section ${label}.` }],
    });

    const content = completion.choices?.[0]?.message?.content || "";
    const payload = { content, updatedAt: new Date().toISOString(), sources: (searchResult.results || []).map((r) => r.url) };
    fs.writeFileSync(fieldFilePath(concours, field), JSON.stringify(payload, null, 2));
    res.json(payload);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erreur serveur lors de la recherche/rédaction" });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const { system, messages } = req.body;
    if (!Array.isArray(messages)) {
      return res.status(400).json({ error: "messages doit être un tableau" });
    }
    const response = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      max_tokens: 1000,
      messages: [{ role: "system", content: system || "" }, ...messages],
    });
    const reply = response.choices?.[0]?.message?.content || "";
    res.json({ reply });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Backend CAP CONCOURS (Groq + Tavily) sur le port ${PORT}`));