const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
require("dotenv").config();
const OpenAI = require("openai");

const app = express();
app.use(cors());
app.use(express.json());

// Sert les PDF directement (ex: /files/enam/cours/exercice.pdf)
app.use("/files", express.static(path.join(__dirname, "files")));

// Liste les documents disponibles pour un concours + une catégorie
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
app.listen(PORT, () => console.log(`Backend CAP CONCOURS (Groq) sur le port ${PORT}`));