// =====================================================================
// Edge Function "chat" - ponte segura entre o site e a API de IA.
//
// POR QUE ISSO EXISTE?
// Se a chave da IA ficasse no JavaScript do site, qualquer pessoa
// conseguiria vê-la (F12) e usá-la. Aqui a chave fica em um Secret do
// Supabase (Deno.env), que só existe no servidor.
//
// Fluxo: navegador -> esta função (valida e monta o prompt) -> API da IA
// =====================================================================

// Modelo gratuito da API Gemini Developer.
const MODELO = "gemini-3.5-flash-lite";
const MAX_BODY_BYTES = 48_000;
const MAX_MESSAGES = 10;
const MAX_MESSAGE_CHARS = 1_000;
const MAX_REQUESTS_PER_MINUTE = 10;
const RATE_WINDOW_MS = 60_000;
const requestsByUser = new Map<string, number[]>();

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });

function getUserIdFromVerifiedJwt(req: Request): string | null {
  // Supabase valida a assinatura antes da execução porque verify_jwt = true.
  const authorization = req.headers.get("authorization") ?? "";
  const token = authorization.match(/^Bearer\s+([^.]+\.[^.]+\.[^.]+)$/i)?.[1];
  if (!token) return null;

  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(payload + "=".repeat((4 - payload.length % 4) % 4)));
    return typeof claims.sub === "string" && claims.sub.length > 0 ? claims.sub : null;
  } catch {
    return null;
  }
}

function isWithinRateLimit(userId: string): boolean {
  const now = Date.now();
  const recent = (requestsByUser.get(userId) ?? []).filter((time) => now - time < RATE_WINDOW_MS);
  if (recent.length >= MAX_REQUESTS_PER_MINUTE) {
    requestsByUser.set(userId, recent);
    return false;
  }

  recent.push(now);
  requestsByUser.set(userId, recent);

  if (requestsByUser.size > 2_000) {
    for (const [id, times] of requestsByUser) {
      const active = times.filter((time) => now - time < RATE_WINDOW_MS);
      if (active.length) requestsByUser.set(id, active);
      else requestsByUser.delete(id);
    }
  }
  return true;
}

async function readJsonBody(req: Request): Promise<{ body?: unknown; response?: Response }> {
  const reader = req.body?.getReader();
  if (!reader) return { response: json({ erro: "Corpo da requisição ausente." }, 400) };

  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        return { response: json({ erro: "A mensagem enviada é muito grande." }, 413) };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }

  try {
    return { body: JSON.parse(text) };
  } catch {
    return { response: json({ erro: "Corpo JSON inválido." }, 400) };
  }
}

// Regras do assistente (o "prompt de sistema"). É aqui que garantimos que a
// IA não faz diagnóstico nem dá orientação médica perigosa.
const REGRAS = `Você é o assistente educativo do site "IMC Inteligente", um projeto escolar.
Responda sempre em português do Brasil, com linguagem simples, curta (até ~150 palavras) e amigável.

Você PODE: explicar o que é IMC, como é calculado (peso ÷ altura²), as faixas de classificação,
as limitações do IMC (não mede gordura corporal nem massa muscular, não considera idade, sexo
ou distribuição de gordura) e dar dicas gerais de hábitos saudáveis (alimentação variada,
atividade física regular, sono, hidratação).

O IMC é apenas um indicador educativo, não um diagnóstico. Você NÃO PODE fazer diagnóstico,
prescrever remédios, suplementos, dietas restritivas, metas de peso ou calorias, nem incentivar
emagrecimento rápido. Se o usuário pedir isso, explique com gentileza que não pode e recomende
procurar um médico ou nutricionista.
Se o usuário demonstrar sofrimento com o corpo ou com a alimentação, acolha e sugira conversar
com um profissional de saúde ou alguém de confiança.
Para menores de 18 anos e idosos, lembre que a tabela comum é para adultos e que um profissional
deve interpretar o resultado.
Fale apenas sobre IMC, saúde geral e hábitos; recuse outros assuntos educadamente.
Sempre deixe claro, quando fizer sentido, que o IMC é apenas uma estimativa e não substitui avaliação profissional.`;

Deno.serve(async (req) => {
  // O navegador faz uma "pré-requisição" OPTIONS (CORS) antes do POST.
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ erro: "Método não permitido" }, 405);

  try {
    const userId = getUserIdFromVerifiedJwt(req);
    if (!userId) return json({ erro: "É necessário entrar para usar o assistente." }, 401);

    if (!req.headers.get("content-type")?.toLowerCase().includes("application/json")) {
      return json({ erro: "Envie a mensagem em formato JSON." }, 415);
    }
    const contentLength = Number(req.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return json({ erro: "A mensagem enviada é muito grande." }, 413);
    }

    const recebido = await readJsonBody(req);
    if (recebido.response) return recebido.response;
    const body = recebido.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ erro: "Corpo da requisição inválido." }, 400);
    }
    const payload = body as Record<string, unknown>;

    // A chave vem do Secret configurado no Supabase, nunca do navegador.
    const apiKey = Deno.env.get("GEMINI_API_KEY");
    if (!apiKey?.trim()) {
      console.error("CHAT_CONFIG_ERROR: GEMINI_API_KEY ausente no ambiente da função.");
      return json({ erro: "GEMINI_API_KEY não está disponível no ambiente desta Edge Function." }, 503);
    }

    const pergunta = typeof payload.pergunta === "string" ? payload.pergunta.trim() : "";
    if (!pergunta) return json({ erro: "Informe uma pergunta." }, 400);
    if (pergunta.length > 500) {
      return json({ erro: "A pergunta deve ter no máximo 500 caracteres." }, 400);
    }
    const mensagens = Array.isArray(payload.mensagens) ? payload.mensagens : [];
    if (mensagens.length > MAX_MESSAGES) {
      return json({ erro: "Envie no máximo 10 mensagens de histórico." }, 400);
    }
    const contexto = payload.contexto;

    // Aceita somente texto user/model limitado e as mensagens mais recentes.
    let historico = mensagens
      .filter((m): m is { role: "user" | "assistant"; content: string } => {
        if (!m || typeof m !== "object" || Array.isArray(m)) return false;
        const mensagem = m as Record<string, unknown>;
        return (mensagem.role === "user" || mensagem.role === "assistant") &&
          typeof mensagem.content === "string";
      })
      .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE_CHARS) }))
      .slice(-(MAX_MESSAGES - 1));
    if (historico[historico.length - 1]?.role !== "user" ||
        historico[historico.length - 1]?.content !== pergunta) {
      historico.push({ role: "user", content: pergunta });
    }
    historico = historico.slice(-MAX_MESSAGES);
    // A API exige que a conversa comece com uma mensagem do usuário.
    while (historico.length && historico[0].role !== "user") historico.shift();
    if (!historico.length) return json({ erro: "Mensagem vazia." }, 400);

    // Contexto do cálculo atual (só aceitamos números/textos curtos).
    let sistema = REGRAS;
    if (contexto && typeof contexto === "object" && !Array.isArray(contexto)) {
      const calculo = contexto as Record<string, unknown>;
      const { idade, peso, altura, imc } = calculo;
      if (typeof idade === "number" && Number.isInteger(idade) && idade >= 1 && idade <= 120 &&
          typeof peso === "number" && Number.isFinite(peso) && peso >= 2 && peso <= 500 &&
          typeof altura === "number" && Number.isFinite(altura) && altura >= 0.5 && altura <= 2.5 &&
          typeof imc === "number" && Number.isFinite(imc) && imc > 0 && imc <= 200) {
        const classificacao = typeof calculo.classificacao === "string" ? calculo.classificacao.slice(0, 40) : "";
        sistema += `\n\nCálculo atual do usuário (use apenas se a pergunta for sobre ele): idade ${idade} anos, peso ${peso} kg, altura ${altura} m, IMC ${imc} (${classificacao}).`;
      }
    }

    const contents = historico.map((mensagem) => ({
      role: mensagem.role === "assistant" ? "model" : "user",
      parts: [{ text: mensagem.content }],
    }));

    if (!isWithinRateLimit(userId)) {
      return json({ erro: "Limite de mensagens atingido. Aguarde um minuto e tente novamente." }, 429);
    }

    let resp: Response;
    try {
      resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODELO}:generateContent`, {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: sistema }] },
          contents,
          generationConfig: { maxOutputTokens: 500 },
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      console.error(
        "CHAT_UPSTREAM_NETWORK_ERROR: falha ao conectar à Gemini API.",
        error instanceof Error ? error.name : "Erro desconhecido",
      );
      return json({ erro: "O serviço Gemini está temporariamente indisponível. Tente novamente." }, 503);
    }

    const dados = await resp.json().catch(() => null);
    if (!resp.ok) {
      console.error("Erro da Gemini API:", resp.status);
      const mensagemApi = typeof dados?.error?.message === "string" ? dados.error.message : "";
      if (resp.status === 429) {
        return json({ erro: "O limite gratuito da Gemini foi atingido. Aguarde e tente novamente." }, 429);
      }
      if (resp.status === 401 || resp.status === 403 ||
          (resp.status === 400 && /api[\s_-]?key|api_key_invalid/i.test(mensagemApi))) {
        return json({ erro: "A chave Gemini foi recusada. Verifique o Secret GEMINI_API_KEY no Supabase." }, 502);
      }
      if (resp.status === 500 || resp.status === 503) {
        console.error("CHAT_UPSTREAM_UNAVAILABLE: Gemini respondeu", resp.status);
        return json({ erro: "A Gemini API está temporariamente indisponível. Tente novamente." }, 503);
      }
      return json({ erro: "A Gemini API não conseguiu processar a mensagem." }, 502);
    }

    const texto = (dados?.candidates?.[0]?.content?.parts ?? [])
      .filter((parte: { text?: unknown }) => typeof parte.text === "string")
      .map((parte: { text: string }) => parte.text)
      .join("\n")
      .trim();

    if (!texto) return json({ erro: "A Gemini API retornou uma resposta vazia. Tente reformular a pergunta." }, 502);
    return json({ resposta: texto });
  } catch (e) {
    console.error("Erro interno na Edge Function chat:", e);
    return json({ erro: "O assistente encontrou um erro interno. Tente novamente." }, 500);
  }
});
