/* =====================================================================
   IMC Inteligente - lógica do site
   Partes: 0) configuração  1) tema  2) login  3) cálculo do IMC
           4) histórico (Supabase)  5) assistente IA (Edge Function)
   ===================================================================== */

/* ---------- 0) CONFIGURAÇÃO ----------
   Cole aqui a URL e a chave PÚBLICA (anon / publishable) do seu projeto
   (Supabase > Project Settings > API). Essa chave é feita para ficar no
   navegador: quem protege os dados é o RLS configurado no banco.
   NUNCA cole aqui a chave da IA nem a "service_role". */
const SUPABASE_URL = "https://wguihetvndraihnxbohc.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_xKDydmjy6itzGWFPoHaTUg_gejm9kyN";

const supabaseConfigurado =
  SUPABASE_URL.startsWith("https://") &&
  !SUPABASE_URL.includes("COLE_AQUI") &&
  SUPABASE_ANON_KEY.length > 0 &&
  !SUPABASE_ANON_KEY.includes("COLE_AQUI");
let db = null;
if (supabaseConfigurado && window.supabase) {
  try {
    db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  } catch (error) {
    console.error("Configuração do Supabase inválida:", error);
  }
}
const $ = (id) => document.getElementById(id);

/* Estado em memória */
let calculoAtual = null;   // último cálculo (enviado como contexto para a IA)
let historicoChat = [];    // conversa enviada à Edge Function
let modoCadastro = false;  // false = tela de entrar, true = criar conta

/* ---------- 1) TEMA CLARO / ESCURO ---------- */
$("btn-theme").addEventListener("click", () => {
  const novo = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = novo;
  localStorage.setItem("tema", novo);
});

/* ---------- 2) LOGIN, CADASTRO E LOGOUT (Supabase Auth) ----------
   As senhas são tratadas pelo Supabase Auth (guardadas com hash).
   Nosso código nunca salva senha em tabela alguma. */
$("auth-troca").addEventListener("click", () => {
  modoCadastro = !modoCadastro;
  $("auth-submit").textContent = modoCadastro ? "Criar conta" : "Entrar";
  $("auth-troca").textContent = modoCadastro ? "Entrar" : "Criar conta";
  $("auth-troca-texto").textContent = modoCadastro ? "Já tem conta?" : "Ainda não tem conta?";
  $("auth-senha").autocomplete = modoCadastro ? "new-password" : "current-password";
  $("auth-msg").textContent = "";
});

$("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("auth-email").value.trim();
  const senha = $("auth-senha").value;
  const msg = $("auth-msg");
  msg.className = "msg error";

  if (!email || senha.length < 6) {
    msg.textContent = "Informe um e-mail válido e uma senha com pelo menos 6 caracteres.";
    return;
  }

  $("auth-submit").disabled = true;
  msg.className = "msg";
  msg.textContent = "Aguarde...";

  if (!db) {
    $("auth-submit").disabled = false;
    msg.className = "msg error";
    msg.textContent = mensagemConfiguracaoSupabase();
    return;
  }

  try {
    const { data, error } = modoCadastro
      ? await db.auth.signUp({ email, password: senha })
      : await db.auth.signInWithPassword({ email, password: senha });

    if (error) {
      msg.className = "msg error";
      msg.textContent = traduzirErroAuth(error.message);
      return;
    }
    // Se a confirmação por e-mail estiver ligada, o cadastro não gera sessão ainda.
    if (modoCadastro && !data.session) {
      msg.textContent = "Conta criada! Confirme seu e-mail e depois entre.";
      return;
    }
    msg.textContent = "";
    // Em caso de sucesso, onAuthStateChange (abaixo) troca a tela sozinho.
  } catch (error) {
    console.error("Falha na autenticação:", error);
    msg.className = "msg error";
    msg.textContent = "Não foi possível conectar ao Supabase. Verifique sua conexão e tente novamente.";
  } finally {
    $("auth-submit").disabled = false;
  }
});

function mensagemConfiguracaoSupabase() {
  if (!window.supabase) return "Não foi possível carregar a biblioteca do Supabase. Verifique sua conexão.";
  return "Configure SUPABASE_URL e SUPABASE_ANON_KEY no início de script.js usando os valores do painel do Supabase.";
}

function traduzirErroAuth(texto) {
  if (/invalid login/i.test(texto)) return "E-mail ou senha incorretos.";
  if (/already registered/i.test(texto)) return "Este e-mail já tem conta. Use a opção Entrar.";
  if (/password/i.test(texto)) return "A senha precisa ter pelo menos 6 caracteres.";
  if (/rate limit/i.test(texto)) return "Muitas tentativas. Aguarde um pouco e tente de novo.";
  return "Não foi possível concluir. Tente novamente.";
}

$("btn-logout").addEventListener("click", async () => {
  if (!db) return;
  try {
    const { error } = await db.auth.signOut();
    if (error) {
      console.error("Falha ao sair:", error);
      alert("Não foi possível sair da conta. Tente novamente.");
    }
  } catch (error) {
    console.error("Falha ao sair:", error);
    alert("Não foi possível conectar ao Supabase. Tente novamente.");
  }
});

/* O Supabase avisa sempre que o usuário entra ou sai. É o "coração" do login. */
if (db) {
  db.auth.onAuthStateChange((_evento, sessao) => {
    // setTimeout evita travar a biblioteca ao fazer chamadas dentro deste callback
    setTimeout(() => atualizarTela(sessao), 0);
  });
} else {
  $("auth-msg").className = "msg error";
  $("auth-msg").textContent = mensagemConfiguracaoSupabase();
}

function atualizarTela(sessao) {
  const logado = !!sessao;
  $("auth-section").hidden = logado;
  $("app-section").hidden = !logado;
  $("btn-logout").hidden = !logado;
  $("user-email").hidden = !logado;
  $("user-email").textContent = logado ? (sessao.user.email || "") : "";

  if (logado) {
    carregarHistorico();
    if (!$("chat-log").children.length) iniciarChat();
  } else {
    novoCalculo();
    calculoAtual = null;
    historicoChat = [];
    $("chat-log").innerHTML = "";
    $("hist-corpo").innerHTML = "";
    $("hist-tabela").hidden = true;
    $("hist-vazio").hidden = true;
    $("hist-status").textContent = "";
  }
}

/* ---------- 3) CÁLCULO DO IMC ---------- */

// Classificação da OMS para adultos
function classificar(imc) {
  if (imc < 18.5) return { texto: "Abaixo do peso", faixa: "abaixo" };
  if (imc < 25)   return { texto: "Peso normal", faixa: "normal" };
  if (imc < 30)   return { texto: "Sobrepeso", faixa: "sobrepeso" };
  if (imc < 35)   return { texto: "Obesidade grau I", faixa: "ob1" };
  if (imc < 40)   return { texto: "Obesidade grau II", faixa: "ob2" };
  return { texto: "Obesidade grau III", faixa: "ob2" };
}

// Aceita vírgula ou ponto ("1,70" ou "1.70")
const lerNumero = (texto) => Number(String(texto).trim().replace(",", "."));
const fmt = (n, casas = 2) => n.toLocaleString("pt-BR", { minimumFractionDigits: casas, maximumFractionDigits: casas });

$("imc-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const erro = $("form-error");
  erro.textContent = "";

  const idade = Math.round(lerNumero($("idade").value));
  const peso = lerNumero($("peso").value);
  const altura = Math.round(lerNumero($("altura").value) * 100) / 100; // 2 casas, igual ao banco

  // Validação: evita valores impossíveis e divisão por zero
  if (!(idade >= 1 && idade <= 120)) return (erro.textContent = "Informe uma idade entre 1 e 120 anos.");
  if (!(peso >= 2 && peso <= 500)) return (erro.textContent = "Informe um peso entre 2 e 500 kg.");
  if (!(altura >= 0.5 && altura <= 2.5)) return (erro.textContent = "Informe a altura em metros, entre 0,50 e 2,50 (ex.: 1,70).");

  // FÓRMULA: IMC = peso / (altura × altura)
  const imc = Math.round((peso / (altura * altura)) * 100) / 100;
  const { texto, faixa } = classificar(imc);
  calculoAtual = { idade, peso, altura, imc, classificacao: texto };

  mostrarResultado(calculoAtual, faixa);
  await salvarCalculo(calculoAtual);
});

function mostrarResultado(c, faixa) {
  $("res-imc").textContent = fmt(c.imc);
  $("res-classe").textContent = c.classificacao;
  $("result-head").dataset.faixa = faixa;
  $("res-peso").textContent = fmt(c.peso) + " kg";
  $("res-altura").textContent = fmt(c.altura) + " m";
  $("aviso-idade").hidden = !(c.idade < 18 || c.idade >= 65);
  $("gauge").setAttribute("aria-label", `IMC ${fmt(c.imc)}, classificação: ${c.classificacao}`);

  $("imc-form").hidden = true;
  $("resultado").hidden = false;

  // Medidor: a escala vai de 15 a 40; valores fora disso ficam nas pontas
  const pct = Math.min(100, Math.max(0, ((c.imc - 15) / (40 - 15)) * 100));
  const marcador = $("gauge-marker");
  marcador.style.left = "0%";
  requestAnimationFrame(() => requestAnimationFrame(() => (marcador.style.left = pct + "%")));
}

function novoCalculo() {
  $("imc-form").reset();
  $("form-error").textContent = "";
  $("save-status").textContent = "";
  $("resultado").hidden = true;
  $("imc-form").hidden = false;
}
$("btn-novo").addEventListener("click", () => { novoCalculo(); $("idade").focus(); });

/* ---------- 4) HISTÓRICO NO SUPABASE ---------- */

async function salvarCalculo(c) {
  const status = $("save-status");
  status.className = "msg";
  status.textContent = "Salvando no histórico...";

  if (!db) {
    status.className = "msg error";
    status.textContent = mensagemConfiguracaoSupabase();
    return;
  }

  // Não enviamos user_id: o banco preenche com auth.uid() (quem está logado).
  try {
    const { data: { user }, error: authError } = await db.auth.getUser();
    if (authError || !user) {
      status.className = "msg error";
      status.textContent = "Sua sessão expirou. Entre novamente para salvar o cálculo.";
      return;
    }

    const { error } = await db.from("calculos_imc").insert({
      idade: c.idade, peso: c.peso, altura: c.altura, imc: c.imc, classificacao: c.classificacao,
    });

    if (error) {
      console.error("Falha ao salvar cálculo:", error);
      status.className = "msg error";
      status.textContent = "Não foi possível salvar este cálculo no histórico.";
      return;
    }
    status.textContent = "Cálculo salvo no seu histórico.";
    carregarHistorico(); // atualiza a lista automaticamente
  } catch (error) {
    console.error("Falha ao salvar cálculo:", error);
    status.className = "msg error";
    status.textContent = "Erro de conexão ao salvar. Verifique sua internet e tente novamente.";
  }
}

async function carregarHistorico() {
  const status = $("hist-status");
  const corpo = $("hist-corpo");
  status.textContent = "";
  corpo.innerHTML = "";
  $("hist-tabela").hidden = true;
  $("hist-vazio").hidden = true;
  if (!db) {
    status.textContent = mensagemConfiguracaoSupabase();
    return;
  }

  // O RLS já garante que só vêm as linhas do usuário logado.
  try {
    const { data: { user }, error: authError } = await db.auth.getUser();
    if (authError) {
      console.error("Falha ao identificar usuário:", authError);
      status.textContent = "Não foi possível verificar sua sessão. Tente novamente.";
      return;
    }
    if (!user) {
      status.textContent = "Entre novamente para carregar seu histórico.";
      return;
    }

    const { data, error } = await db
      .from("calculos_imc")
      .select("id, peso, altura, imc, classificacao, created_at")
      .order("created_at", { ascending: false })
      .limit(30);

    if (error) {
      console.error("Falha ao carregar histórico:", error);
      status.textContent = "Não foi possível carregar o histórico. Tente novamente.";
      return;
    }

    const registros = data || [];
    $("hist-vazio").hidden = registros.length > 0;
    $("hist-tabela").hidden = registros.length === 0;

    registros.forEach((r) => {
      const tr = document.createElement("tr");
      const celulas = [
        ["Data", new Date(r.created_at).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })],
        ["Peso", fmt(Number(r.peso)) + " kg"],
        ["Altura", fmt(Number(r.altura)) + " m"],
        ["IMC", fmt(Number(r.imc))],
        ["Classificação", r.classificacao],
      ];
      celulas.forEach(([rotulo, valor]) => {
        const td = document.createElement("td");
        td.dataset.label = rotulo;
        td.textContent = valor; // textContent (e não innerHTML) evita injeção de HTML
        tr.appendChild(td);
      });

      const tdAcao = document.createElement("td");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-del";
      btn.textContent = "Excluir";
      btn.setAttribute("aria-label", "Excluir cálculo de " + celulas[0][1]);
      btn.addEventListener("click", () => excluirCalculo(r.id));
      tdAcao.appendChild(btn);
      tr.appendChild(tdAcao);

      corpo.appendChild(tr);
    });
  } catch (error) {
    console.error("Falha ao carregar histórico:", error);
    status.textContent = "Erro de conexão ao carregar o histórico. Tente novamente.";
  }
}

async function excluirCalculo(id) {
  if (!confirm("Excluir este cálculo do histórico?")) return;
  try {
    const { error } = await db.from("calculos_imc").delete().eq("id", id);
    if (error) {
      console.error("Falha ao excluir cálculo:", error);
      alert("Não foi possível excluir. Tente novamente.");
      return;
    }
    carregarHistorico();
  } catch (error) {
    console.error("Falha ao excluir cálculo:", error);
    alert("Erro de conexão ao excluir. Tente novamente.");
  }
}

/* ---------- 5) ASSISTENTE IA ----------
   O navegador NÃO fala com a IA diretamente. Ele chama a Edge Function "chat"
   do Supabase, que guarda a chave da IA em segredo no servidor. */

function addBolha(texto, tipo) {
  const div = document.createElement("div");
  div.className = "bubble " + tipo;
  div.textContent = texto;
  $("chat-log").appendChild(div);
  $("chat-log").scrollTop = $("chat-log").scrollHeight;
  return div;
}

function iniciarChat() {
  addBolha("Olá! Sou o assistente do IMC Inteligente. Posso explicar o que é o IMC e dar dicas gerais de hábitos saudáveis. Não faço diagnóstico médico.", "bot");
}

async function mensagemErroAssistente(error) {
  const status = error && error.context && error.context.status;
  const resposta = error && error.context;
  if (resposta && typeof resposta.clone === "function") {
    const body = await resposta.clone().json().catch(() => null);
    if (body && typeof body.erro === "string") return body.erro;
  }
  if (status === 401 || status === 403) return "Sua sessão expirou ou não foi aceita. Entre novamente para usar o assistente.";
  if (status === 404) return "A função chat não está publicada neste projeto Supabase.";
  if (status === 429) return "Limite de uso atingido. Aguarde um minuto e tente novamente.";
  if (status === 503) return "Gemini indisponível ou GEMINI_API_KEY não configurada. Verifique o Secret e tente novamente.";
  if (status === 502) return "A Gemini API recusou a chave ou não respondeu. Verifique o Secret GEMINI_API_KEY e os logs da função.";
  if (status >= 500) return "A função chat encontrou um erro. Confira os logs da Edge Function no Supabase.";
  return "O assistente está indisponível no momento. Tente novamente em instantes.";
}

function limitarHistoricoChat() {
  historicoChat = historicoChat.slice(-10);
  while (historicoChat.length && historicoChat[0].role !== "user") historicoChat.shift();
}

async function perguntar(texto) {
  texto = texto.trim();
  if (!texto) return;
  if (!db) {
    addBolha(mensagemConfiguracaoSupabase(), "bot");
    return;
  }

  addBolha(texto, "user");
  historicoChat.push({ role: "user", content: texto });
  limitarHistoricoChat();
  const digitando = addBolha("Pensando...", "bot typing");
  $("chat-send").disabled = true;

  // Envia a conversa + o cálculo atual (contexto) para a Edge Function.
  // O supabase-js anexa automaticamente o token do usuário logado.
  try {
    const { data, error } = await db.functions.invoke("chat", {
      body: { pergunta: texto, mensagens: historicoChat, contexto: calculoAtual },
    });

    if (error) {
      console.error("Falha na Edge Function chat:", error);
      addBolha(await mensagemErroAssistente(error), "bot");
      historicoChat.pop(); // remove a pergunta sem resposta
      return;
    }
    if (!data || typeof data.resposta !== "string" || !data.resposta.trim()) {
      console.error("Resposta inválida da Edge Function chat:", data);
      addBolha("O assistente retornou uma resposta inválida. Tente novamente em instantes.", "bot");
      historicoChat.pop(); // remove a pergunta sem resposta
      return;
    }
    addBolha(data.resposta, "bot");
    historicoChat.push({ role: "assistant", content: data.resposta });
    limitarHistoricoChat();
  } catch (error) {
    console.error("Falha na Edge Function chat:", error);
    addBolha("Não foi possível conectar ao Supabase. Verifique sua conexão e tente novamente.", "bot");
    historicoChat.pop(); // remove a pergunta sem resposta
  } finally {
    digitando.remove();
    $("chat-send").disabled = false;
  }
}

$("chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const campo = $("chat-input");
  const texto = campo.value;
  campo.value = "";
  perguntar(texto);
});

document.querySelectorAll(".chip").forEach((chip) =>
  chip.addEventListener("click", () => perguntar(chip.textContent))
);

/* ---------- INÍCIO ----------
   Ao abrir a página, verifica se já existe uma sessão salva. */
if (db) {
  db.auth.getSession()
    .then(({ data, error }) => {
      if (error) {
        console.error("Falha ao verificar sessão:", error);
        $("auth-msg").className = "msg error";
        $("auth-msg").textContent = "Não foi possível conectar ao Supabase. Verifique sua conexão.";
        return;
      }
      atualizarTela(data.session);
    })
    .catch((error) => {
      console.error("Falha ao verificar sessão:", error);
      $("auth-msg").className = "msg error";
      $("auth-msg").textContent = "Não foi possível conectar ao Supabase. Verifique sua conexão.";
    });
}
