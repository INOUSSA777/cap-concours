const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
require("dotenv").config();
const OpenAI = require("openai");
const multer = require("multer");
const pdfParse = require("pdf-parse");

const app = express();
app.use(cors());
app.use(express.json());
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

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

const KNOWN_CONCOURS = {
  enaref: "ENAREF", enam: "ENAM", fonction_publique: "Fonction Publique",
  enep: "ENEP", ens: "ENS", sante: "Santé",
  police: "Police", gendarmerie: "Gendarmerie", eaux_et_forets: "Eaux et Forêts",
  bceao: "BCEAO", agriculture: "Agriculture",
  issea: "ISSEA", iford: "IFORD", douanes: "Douanes",
  concours_internationaux: "Concours Internationaux",
};

function fieldFilePath(concours, field) {
  const dir = path.join(__dirname, "data", concours);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${field}.json`);
}

// Sauvegarde permanente : commit direct dans le dépôt GitHub, pour que le
// contenu survive à tous les futurs déploiements Render.
async function commitToGitHub(relativePath, jsonPayload, commitMessage) {
  const owner = process.env.GITHUB_OWNER;
  const repo = process.env.GITHUB_REPO;
  const token = process.env.GITHUB_TOKEN;
  if (!owner || !repo || !token) {
    console.warn("Sauvegarde GitHub non configurée — contenu gardé en local uniquement.");
    return;
  }
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${relativePath}`;
  const contentBase64 = Buffer.from(JSON.stringify(jsonPayload, null, 2)).toString("base64");

  let sha;
  try {
    const getRes = await fetch(apiUrl, { headers: { Authorization: `Bearer ${token}`, "User-Agent": "ino-prepa-backend" } });
    if (getRes.ok) sha = (await getRes.json()).sha;
  } catch (_) {}

  const putRes = await fetch(apiUrl, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "ino-prepa-backend" },
    body: JSON.stringify({ message: commitMessage, content: contentBase64, sha }),
  });
  if (!putRes.ok) console.error("Échec de la sauvegarde GitHub :", putRes.status, await putRes.text());
}

async function tavilySearch(query) {
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.TAVILY_API_key}` },
    body: JSON.stringify({ query, max_results: 5, search_depth: "basic" }),
  });
  if (!response.ok) throw new Error(`Tavily a répondu ${response.status}`);
  return response.json();
}

async function generateField(concours, field) {
  const label = FIELD_LABELS[field];
  if (!label) throw new Error("Champ inconnu : " + field);
  const nomConcours = KNOWN_CONCOURS[concours] || concours.toUpperCase();

  const query = `${nomConcours} concours ${label} conditions programme épreuves Afrique`;
  const searchResult = await tavilySearch(query);
  const sources = (searchResult.results || []).map((r, i) => `Source ${i + 1} (${r.url}) :\n${r.content}`).join("\n\n");

  const systemPrompt =
    `Tu rédiges la section "${label}" de la fiche du concours ${nomConcours} pour l'application INO PREPA. ` +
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
  await commitToGitHub(`data/${concours}/${field}.json`, payload, `Mise à jour ${field} pour ${concours} (via Assistant IA)`);
  return payload;
}

function setFieldManually(concours, field, contenu) {
  const label = FIELD_LABELS[field];
  if (!label) throw new Error("Champ inconnu : " + field);
  const payload = { content: contenu, updatedAt: new Date().toISOString(), sources: [] };
  fs.writeFileSync(fieldFilePath(concours, field), JSON.stringify(payload, null, 2));
  commitToGitHub(`data/${concours}/${field}.json`, payload, `Mise à jour ${field} pour ${concours} (contenu fourni par le développeur)`).catch((e) => console.error(e));
  return payload;
}

app.get("/field/:concours/:field", (req, res) => {
  const { concours, field } = req.params;
  const file = fieldFilePath(concours, field);
  if (!fs.existsSync(file)) return res.json({ content: null, updatedAt: null });
  res.json(JSON.parse(fs.readFileSync(file, "utf8")));
});

app.post("/field/:concours/:field", async (req, res) => {
  try {
    const payload = await generateField(req.params.concours, req.params.field);
    res.json(payload);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erreur serveur lors de la recherche/rédaction" });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const { system, messages } = req.body;
    if (!Array.isArray(messages)) return res.status(400).json({ error: "messages doit être un tableau" });
    const response = await groq.chat.completions.create({
      model: "openai/gpt-oss-120b",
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

// ----------------------------------------------------------------------
// QUIZ — l'admin téléverse un PDF de sujet, l'IA le transforme en QCM.
// ----------------------------------------------------------------------
function quizDir(concours) {
  const dir = path.join(__dirname, "data", concours, "quiz");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function quizSlug(title) {
  return title.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || `quiz_${Date.now()}`;
}

// Liste les quiz disponibles pour un concours (accessible à tout le monde).
app.get("/quiz/:concours", (req, res) => {
  const dir = quizDir(req.params.concours);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const quizzes = files.map((f) => {
    const data = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    return { id: f.replace(/\.json$/, ""), title: data.title, questionCount: (data.questions || []).length };
  });
  res.json({ quizzes });
});

// Récupère un quiz complet (questions + options + bonnes réponses).
app.get("/quiz/:concours/:quizId", (req, res) => {
  const file = path.join(quizDir(req.params.concours), `${req.params.quizId}.json`);
  if (!fs.existsSync(file)) return res.status(404).json({ error: "Quiz introuvable" });
  res.json(JSON.parse(fs.readFileSync(file, "utf8")));
});

// Réservé à l'admin : upload d'un PDF de sujet, transformation en QCM par l'IA.
app.post("/admin/upload-quiz/:concours", upload.single("pdf"), async (req, res) => {
  if (req.headers["x-admin-secret"] !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: "Accès refusé." });
  }
  try {
    const { concours } = req.params;
    if (!req.file) return res.status(400).json({ error: "Aucun fichier PDF reçu." });

    const parsed = await pdfParse(req.file.buffer);
    const rawText = parsed.text.slice(0, 15000); // limite de sécurité pour rester dans le budget de tokens

    const systemPrompt =
      `Tu transformes le texte d'un sujet d'examen en un questionnaire à choix multiples (QCM) structuré, en JSON STRICT. ` +
      `Pour chaque question du sujet original, crée un objet avec : "question" (texte de la question), ` +
      `"options" (tableau de 4 choix de réponse plausibles), "correctIndex" (index 0-3 de la bonne réponse), ` +
      `"explanation" (courte explication de la bonne réponse). Si le texte contient déjà des questions à choix multiples, ` +
      `réutilise-les fidèlement. Si le texte contient des questions ouvertes/rédactionnelles, transforme-les en QCM plausibles ` +
      `basés sur leur contenu. Réponds UNIQUEMENT avec un objet JSON de la forme : ` +
      `{"title": "titre court du sujet", "questions": [...]}. Pas de texte avant/après, pas de markdown.`;

    const completion = await groq.chat.completions.create({
      model: "openai/gpt-oss-120b",
      max_tokens: 4000,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content: rawText }],
    });

    const quizData = JSON.parse(completion.choices?.[0]?.message?.content || "{}");
    if (!Array.isArray(quizData.questions) || quizData.questions.length === 0) {
      return res.status(500).json({ error: "L'IA n'a pas réussi à extraire de questions de ce PDF." });
    }

    const payload = { title: quizData.title || req.file.originalname, questions: quizData.questions, updatedAt: new Date().toISOString() };
    const id = quizSlug(payload.title);
    const filePath = path.join(quizDir(concours), `${id}.json`);
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2));
    await commitToGitHub(`data/${concours}/quiz/${id}.json`, payload, `Ajout du quiz "${payload.title}" pour ${concours} (via upload PDF)`);

    res.json({ id, title: payload.title, questionCount: payload.questions.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erreur lors du traitement du PDF." });
  }
});

// ----------------------------------------------------------------------
// ASSISTANT ADMINISTRATEUR — protégé par un secret.
// ----------------------------------------------------------------------
const ADMIN_TOOLS = [
  {
    type: "function",
    function: {
      name: "remplir_section",
      description: "Recherche les informations à jour sur le web et rédige/écrase une section (présentation, conditions, programme, ou conseils) pour un concours donné.",
      parameters: {
        type: "object",
        properties: {
          concours: { type: "string", description: "Slug du concours parmi : " + Object.keys(KNOWN_CONCOURS).join(", ") },
          section: { type: "string", enum: Object.keys(FIELD_LABELS) },
        },
        required: ["concours", "section"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "definir_contenu_section",
      description: "Enregistre un texte fourni directement par le développeur dans une section précise d'un concours donné, sans recherche web.",
      parameters: {
        type: "object",
        properties: {
          concours: { type: "string", description: "Slug du concours parmi : " + Object.keys(KNOWN_CONCOURS).join(", ") },
          section: { type: "string", enum: Object.keys(FIELD_LABELS) },
          contenu: { type: "string", description: "Le texte exact à enregistrer dans cette section." },
        },
        required: ["concours", "section", "contenu"],
      },
    },
  },
];

app.post("/admin/chat", async (req, res) => {
  if (req.headers["x-admin-secret"] !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: "Accès refusé." });
  }
  try {
    const { messages } = req.body;
    if (!Array.isArray(messages)) return res.status(400).json({ error: "messages doit être un tableau" });

    const systemPrompt =
      `Tu es l'assistant administrateur de l'application INO PREPA, réservé au développeur. Tu as deux outils : ` +
      `(1) remplir_section : recherche le web et rédige toi-même une section (présentation, conditions, programme, conseils) d'un concours. ` +
      `(2) definir_contenu_section : enregistre tel quel un texte que le développeur te fournit directement. ` +
      `Ce n'est pas une simulation : les deux outils écrasent réellement le contenu existant, et la sauvegarde est permanente. ` +
      `Pour les sujets/annales/corrigés en PDF, dis au développeur qu'il doit les téléverser depuis l'écran dédié (pas via toi). ` +
      `Concours connus (slug -> nom) : ${JSON.stringify(KNOWN_CONCOURS)}. ` +
      `Quand le développeur demande plusieurs actions, appelle les outils autant de fois que nécessaire. Résume clairement ce qui a été fait.`;

    let convo = [{ role: "system", content: systemPrompt }, ...messages];
    const actionsLog = [];

    for (let step = 0; step < 8; step++) {
      const completion = await groq.chat.completions.create({
        model: "openai/gpt-oss-120b",
        max_tokens: 800,
        messages: convo,
        tools: ADMIN_TOOLS,
        tool_choice: "auto",
      });
      const msg = completion.choices[0].message;
      convo.push(msg);

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        return res.json({ reply: msg.content || "", actions: actionsLog });
      }

      for (const call of msg.tool_calls) {
        const args = JSON.parse(call.function.arguments || "{}");
        let resultText;
        try {
          const result = call.function.name === "definir_contenu_section"
            ? setFieldManually(args.concours, args.section, args.contenu)
            : await generateField(args.concours, args.section);
          actionsLog.push({ concours: args.concours, section: args.section, status: "ok" });
          resultText = `Section "${args.section}" du concours "${args.concours}" mise à jour avec succès. Contenu : ${result.content}`;
        } catch (e) {
          actionsLog.push({ concours: args.concours, section: args.section, status: "erreur", error: e.message });
          resultText = `Erreur en modifiant "${args.section}" pour "${args.concours}" : ${e.message}`;
        }
        convo.push({ role: "tool", tool_call_id: call.id, content: resultText });
      }
    }
    res.json({ reply: "J'ai effectué plusieurs actions mais je m'arrête là (limite de sécurité atteinte).", actions: actionsLog });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erreur serveur (assistant admin)" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Backend INO PREPA (Groq + Tavily) sur le port ${PORT}`));
