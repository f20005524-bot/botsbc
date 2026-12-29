const fs = require('node:fs');
const path = require('node:path');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  GatewayIntentBits,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  REST,
  Routes,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
require('dotenv').config();

const required = ['DISCORD_TOKEN', 'CLIENT_ID', 'GUILD_ID', 'APPROVED_ROLE_ID'];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) throw new Error(`Configure no .env: ${missing.join(', ')}`);

const V2 = MessageFlags.IsComponentsV2 ?? 32768;
const PANEL_CHANNEL_ID = process.env.WHITELIST_CHANNEL_ID || '1579282278947885098';
const LOG_CHANNEL_ID = process.env.WHITELIST_LOG_CHANNEL_ID || '1579282360799727626';
const PROGRESS_CHANNEL_ID = process.env.WHITELIST_PROGRESS_CHANNEL_ID || '1580973563924717689';
const WHITELIST_REVIEWER_ROLE_ID = '1579282224921190472';
const REMOVE_ON_APPROVAL_ROLE_ID = '1579282142406512825';
const ROBLOX_GROUP_ID = process.env.ROBLOX_GROUP_ID || '718497531';
const ROBLOX_API_KEY = process.env.ROBLOX_API_KEY;
const APPLICATION_TIMEOUT_MS = 15 * 60 * 1000;
const DATA_FILE = path.join(__dirname, '..', 'data', 'whitelist.json');
const QUESTIONS = [
  'Qual é o seu nome de usuário no Roblox?',
  'Qual sua faixa-etária no roblox?',
  'Qual seu nome e sobrenome no roleplay?',
  'Faça uma história breve do seu personagem.',
  'Mande pedido no nosso grupo (Obrigatório):\nhttps://www.roblox.com/pt/communities/718497531/S-o-Bernardo-do-Campo#!/about',
  'Durante uma abordagem policial, você acredita que o policial está cometendo uma infração. Como deve agir?',
  'Você presencia um assalto e reconhece um dos envolvidos fora do jogo. Como deve proceder?',
  'Seu personagem é rendido por três indivíduos armados. Qual seria sua reação?',
  'Você presencia alguém quebrando as regras do servidor. Qual é o procedimento correto?',
  'Seu personagem sofre um acidente grave durante uma perseguição. Como você interpretaria a situação?',
];

function loadData() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') console.error('Falha ao ler dados:', error); return { pending: {}, submissions: {} }; }
}
let data = loadData();
const expiryTimers = new Map();
function saveData() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}
const txt = (content) => ({ type: 10, content });
const sep = () => ({ type: 14, divider: true, spacing: 1 });
const container = (components, color = 0x2b2d31) => ({ type: 17, accent_color: color, components });
const v2 = (components) => ({ flags: V2, components });
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent], partials: ['CHANNEL'] });

async function updateProgressLog(record, status) {
  try {
    const channel = await client.channels.fetch(PROGRESS_CHANNEL_ID);
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error('O canal de andamento configurado não é um canal de texto.');
    const total = (record.questions || QUESTIONS).length;
    const stateText = {
      in_progress: 'Em andamento',
      submitted: 'Respostas enviadas; aguardando análise',
      cancelled: 'Cancelada pelo candidato',
    }[status] || status;
    const answered = record.answers?.length || 0;
    const payload = {
      ...v2([container([
        txt(`## Whitelist — ${stateText}`), sep(),
        txt(`**Candidato:** <@${record.userId}>\n**Progresso:** ${answered}/${total} perguntas\n**Iniciada:** <t:${Math.floor(record.startedAt / 1000)}:R>`),
      ], status === 'cancelled' ? 0xed4245 : 0x5865f2)]),
      allowedMentions: { users: [] },
    };
    let progressMessage = record.progressMessageId
      ? await channel.messages.fetch(record.progressMessageId).catch(() => null)
      : null;
    if (progressMessage) await progressMessage.edit(payload);
    else {
      progressMessage = await channel.send(payload);
      record.progressMessageId = progressMessage.id;
    }
    saveData();
  } catch (error) {
    console.warn('Não foi possível atualizar o log de andamento da whitelist:', error.message);
  }
}

function clearApplicationExpiry(userId) {
  const timer = expiryTimers.get(userId);
  if (timer) clearTimeout(timer);
  expiryTimers.delete(userId);
}

function scheduleApplicationExpiry(userId, session) {
  clearApplicationExpiry(userId);
  const deadline = (session.lastQuestionAt || session.startedAt) + APPLICATION_TIMEOUT_MS;
  const timer = setTimeout(() => {
    expireApplication(userId, session).catch((error) => console.error('Falha ao expirar whitelist:', error));
  }, Math.max(0, deadline - Date.now()));
  timer.unref?.();
  expiryTimers.set(userId, timer);
}

async function expireApplication(userId, expectedSession) {
  const session = data.pending[userId];
  if (!session || session !== expectedSession) return;
  const deadline = (session.lastQuestionAt || session.startedAt) + APPLICATION_TIMEOUT_MS;
  if (Date.now() < deadline) {
    scheduleApplicationExpiry(userId, session);
    return;
  }
  clearApplicationExpiry(userId);
  delete data.pending[userId];
  saveData();
  await updateProgressLog(session, 'cancelled');
  try {
    const user = await client.users.fetch(userId);
    await user.send(v2([container([
      txt('## Whitelist expirada'), sep(),
      txt('O formulário expirou porque uma pergunta ficou sem resposta por mais de 15 minutos. Para tentar novamente, inicie uma nova whitelist pelo painel do servidor.'),
    ], 0xed4245)]));
  } catch (error) {
    console.warn('Não foi possível avisar por DM que a whitelist expirou:', error.message);
  }
}

async function restoreApplicationExpiryTimers() {
  for (const [userId, session] of Object.entries(data.pending)) {
    if ((session.lastQuestionAt || session.startedAt) + APPLICATION_TIMEOUT_MS <= Date.now()) {
      await expireApplication(userId, session);
    } else {
      scheduleApplicationExpiry(userId, session);
    }
  }
}

async function removeWhitelistCommand() {
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  const commands = await rest.get(Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID));
  const oldCommand = commands.find((command) => command.name === 'whitelist');
  if (oldCommand) {
    await rest.delete(Routes.applicationGuildCommand(process.env.CLIENT_ID, process.env.GUILD_ID, oldCommand.id));
    console.log('Comando /whitelist removido do servidor.');
  }
}

function makePanelPayload() {
  const menu = new StringSelectMenuBuilder()
    .setCustomId('wl:start')
    .setPlaceholder('Faça uma seleção')
    .addOptions({ label: 'Iniciar whitelist', description: 'Responder às perguntas por mensagem direta', value: 'start', emoji: '📝' });
  const row = new ActionRowBuilder().addComponents(menu);
  return v2([container([
    txt('## Allowlist (SBC)'), sep(),
    txt('O processo de entrada no servidor é realizado por meio de uma whitelist manual, mediante o preenchimento e envio do formulário de verificação.'),
    txt('As solicitações serão avaliadas pela equipe administrativa. Responda com honestidade e clareza; o envio do formulário não garante aprovação.'),
    txt('Selecione abaixo para iniciar. O bot enviará as perguntas na sua DM.'), sep(),
    { type: 1, components: row.toJSON().components },
  ], 0x5865f2)]);
}

function hasWhitelistSelector(message) {
  const containsSelector = (components) => components.some((component) =>
    component.customId === 'wl:start' || containsSelector(component.components || []));
  return containsSelector(message.components || []);
}

async function ensurePanel() {
  const channel = await client.channels.fetch(PANEL_CHANNEL_ID);
  if (!channel || channel.type !== ChannelType.GuildText) throw new Error('WHITELIST_CHANNEL_ID não aponta para um canal de texto acessível.');
  let existing = null;
  if (data.panelMessageId) {
    existing = await channel.messages.fetch(data.panelMessageId).catch(() => null);
    if (existing && (!existing.author || existing.author.id !== client.user.id || !hasWhitelistSelector(existing))) existing = null;
  }
  if (!existing) {
    const recent = await channel.messages.fetch({ limit: 100 });
    existing = recent.find((message) => message.author.id === client.user.id && hasWhitelistSelector(message)) || null;
  }
  if (existing) {
    await existing.edit(makePanelPayload());
    data.panelMessageId = existing.id;
    console.log(`Painel existente atualizado em #${channel.name}.`);
  } else {
    const panel = await channel.send(makePanelPayload());
    data.panelMessageId = panel.id;
    console.log(`Painel de whitelist publicado automaticamente em #${channel.name}.`);
  }
  saveData();
}

function renderSubmission(submission, includeStatus = false) {
  const questions = submission.questions || QUESTIONS;
  const detail = submission.answers.map((answer, i) => `**${i + 1}. ${questions[i]}**\n${answer}`).join('\n\n');
  const status = includeStatus
    ? `**Status:** ${submission.status === 'approved' ? 'Aprovada' : 'Recusada'}\n**Motivo:** ${submission.reason}\n**Analisada por:** <@${submission.reviewedBy}>\n**Data da análise:** <t:${Math.floor(new Date(submission.reviewedAt).getTime() / 1000)}:F>${submission.status === 'approved' ? `\n**Apelido:** ${submission.nicknameUpdateFailed ? 'não foi possível atualizar; revisar permissões' : 'atualizado com o nome do personagem'}\n**Grupo Roblox:** ${submission.robloxGroupStatus === 'accepted' ? 'entrada aceita' : submission.robloxGroupStatus === 'not_configured' ? 'integração não configurada' : submission.robloxGroupStatus === 'failed' ? `falhou: ${submission.robloxGroupError}` : 'não processado'}` : ''}`
    : `**Recebida:** <t:${Math.floor(new Date(submission.submittedAt).getTime() / 1000)}:F>`;
  return [
    txt(`## Candidatura de ${submission.username || `<@${submission.userId}>`}`), sep(),
    txt(`**Candidato:** <@${submission.userId}>\n${status}`), sep(),
    txt(detail),
  ];
}

function reviewedMessageComponents(submission) {
  const components = renderSubmission(submission, true);
  if (submission.status === 'approved' && ['failed', 'not_configured'].includes(submission.robloxGroupStatus)) {
    const retryButton = new ButtonBuilder()
      .setCustomId(`wl:retry-roblox:${submission.id}`)
      .setLabel('Tentar grupo Roblox de novo')
      .setStyle(ButtonStyle.Primary);
    components.push(sep(), { type: 1, components: [retryButton.toJSON()] });
  }
  return components;
}

function canReviewWhitelist(interaction) {
  if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return true;
  const roles = interaction.member?.roles;
  return Array.isArray(roles)
    ? roles.includes(WHITELIST_REVIEWER_ROLE_ID)
    : roles?.cache?.has(WHITELIST_REVIEWER_ROLE_ID) ?? false;
}

function decisionButtons(id) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`wl:quick:approve:${id}`).setLabel('Aceitar').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`wl:quick:reject:${id}`).setLabel('Recusar').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`wl:decision:approve:${id}`).setLabel('Aceitar com motivo').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`wl:decision:reject:${id}`).setLabel('Recusar com motivo').setStyle(ButtonStyle.Danger),
  );
}

async function refreshPendingReviewButtons() {
  const pending = Object.values(data.submissions).filter((submission) => submission.status === 'pending' && submission.logMessageId);
  if (!pending.length) return;
  const channel = await client.channels.fetch(LOG_CHANNEL_ID);
  for (const submission of pending) {
    const message = await channel.messages.fetch(submission.logMessageId).catch(() => null);
    if (!message) continue;
    const buttons = decisionButtons(submission.id);
    await message.edit({ ...v2([container([
      ...renderSubmission(submission), sep(),
      { type: 1, components: buttons.toJSON().components },
    ], 0x5865f2)]) });
  }
}

async function refreshRobloxRetryButtons() {
  const failedApprovals = Object.values(data.submissions).filter((submission) =>
    submission.status === 'approved' && ['failed', 'not_configured'].includes(submission.robloxGroupStatus) && submission.logMessageId);
  if (!failedApprovals.length) return;
  const channel = await client.channels.fetch(LOG_CHANNEL_ID);
  for (const submission of failedApprovals) {
    const message = await channel.messages.fetch(submission.logMessageId).catch(() => null);
    if (message) await message.edit({ ...v2([container(reviewedMessageComponents(submission), 0x57f287)]) });
  }
  console.log(`Botão de nova tentativa do grupo Roblox atualizado em ${failedApprovals.length} candidatura(s).`);
}

async function acceptRobloxGroupRequest(username) {
  if (!ROBLOX_API_KEY) return { status: 'not_configured' };
  const lookup = await fetch('https://users.roblox.com/v1/usernames/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: false }),
  });
  if (!lookup.ok) throw new Error(`Busca do usuário Roblox retornou HTTP ${lookup.status}.`);
  const lookupData = await lookup.json();
  const robloxUser = (lookupData.data || []).find((user) =>
    user.name?.toLowerCase() === username.toLowerCase() || user.requestedUsername?.toLowerCase() === username.toLowerCase());
  if (!robloxUser) throw new Error(`Não encontrei a conta Roblox "${username}".`);

  const response = await fetch(`https://apis.roblox.com/cloud/v2/groups/${ROBLOX_GROUP_ID}/join-requests/${robloxUser.id}:accept`, {
    method: 'POST',
    headers: {
      'x-api-key': ROBLOX_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Aceitação no grupo Roblox retornou HTTP ${response.status}${detail ? `: ${detail.slice(0, 250)}` : ''}.`);
  }
  return { status: 'accepted', userId: String(robloxUser.id), username: robloxUser.name };
}

function normalizeRoleplayName(name) {
  return name.normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase('pt-BR')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

async function findRoleplayNameConflict(guild, roleplayName, excludedUserId) {
  const normalizedName = normalizeRoleplayName(roleplayName);
  const members = await guild.members.fetch();
  return members.find((member) => {
    if (member.user.bot || member.id === excludedUserId) return false;
    const memberNames = [member.nickname, member.displayName].filter(Boolean);
    return memberNames.some((name) => normalizeRoleplayName(name) === normalizedName);
  }) || null;
}

async function sendQuestion(user, session) {
  const questions = session.questions || QUESTIONS;
  const questionIndex = session.answers.length;
  const question = questions[questionIndex];
  const answerLimit = questionIndex === 2 ? 32 : 250;
  await user.send(v2([container([
    txt('## Whitelist — SBC'), sep(),
    txt(`**Pergunta ${session.answers.length + 1} de ${questions.length}**\n${question}`), sep(),
    txt(`Sua resposta pode ter até ${answerLimit} caracteres${questionIndex === 2 ? ' para caber no apelido do servidor' : ''}.`), sep(),
    txt('Responda com uma mensagem nesta conversa. Digite **cancelar** para encerrar a candidatura.'),
  ], 0x5865f2)]));
  session.lastQuestionAt = Date.now();
  saveData();
  scheduleApplicationExpiry(user.id, session);
}

async function startApplication(interaction) {
  await interaction.deferReply({ ephemeral: true });
  const user = interaction.user;
  if (data.pending[user.id]) {
    await interaction.editReply({ content: 'Você já tem uma candidatura em andamento. Confira sua DM.' });
    return;
  }
  if (Object.values(data.submissions).some((s) => s.userId === user.id && s.status === 'pending')) {
    await interaction.editReply({ content: 'Sua candidatura já está aguardando análise da equipe.' });
    return;
  }
  try {
    const session = { userId: user.id, guildId: interaction.guildId, startedAt: Date.now(), questions: [...QUESTIONS], answers: [] };
    await user.send(v2([container([
      txt('## Candidatura iniciada'), sep(),
      txt('Vou enviar as perguntas por aqui, uma de cada vez. Responda cada pergunta com uma mensagem nesta DM.'),
    ], 0x5865f2)]));
    data.pending[user.id] = session;
    saveData();
    await updateProgressLog(session, 'in_progress');
    await sendQuestion(user, session);
    await interaction.editReply({ content: 'Pronto! Enviei a primeira pergunta na sua DM.' });
  } catch (error) {
    console.error('Não foi possível iniciar DM:', error);
    await interaction.editReply({ content: 'Não consegui enviar uma DM. Ative as mensagens diretas deste servidor e tente novamente.' });
  }
}

async function finishApplication(user, session) {
  clearApplicationExpiry(user.id);
  const id = `${Date.now().toString(36)}-${user.id}`;
  const submission = { id, userId: user.id, guildId: session.guildId, questions: session.questions || QUESTIONS, answers: session.answers, startedAt: session.startedAt, progressMessageId: session.progressMessageId, submittedAt: new Date().toISOString(), status: 'pending' };
  data.submissions[id] = submission;
  delete data.pending[user.id];
  saveData();
  submission.username = user.username;
  saveData();
  const reviewChannel = await client.channels.fetch(LOG_CHANNEL_ID);
  if (!reviewChannel || reviewChannel.type !== ChannelType.GuildText) throw new Error('WHITELIST_LOG_CHANNEL_ID não aponta para um canal de texto acessível.');
  const row = decisionButtons(id);
  const logMessage = await reviewChannel.send({ ...v2([container([
    ...renderSubmission(submission), sep(),
    { type: 1, components: row.toJSON().components },
  ], 0x5865f2)]), allowedMentions: { users: [] } });
  submission.logMessageId = logMessage.id;
  saveData();
  await updateProgressLog(submission, 'submitted');
  await user.send(v2([container([txt('## Candidatura enviada'), sep(), txt('Suas respostas foram encaminhadas à equipe. Você receberá o resultado por aqui.')], 0x57f287)]));
}

async function applyWhitelistDecision(interaction, submission, action, reason) {
  submission.reason = reason || 'Sem motivo informado.';
  if (action === 'approve') {
    const guild = await client.guilds.fetch(submission.guildId);
    const member = await guild.members.fetch(submission.userId);
    const roleplayName = submission.answers[2]?.trim();
    const conflict = roleplayName ? await findRoleplayNameConflict(guild, roleplayName, submission.userId) : null;
    if (conflict) {
      const error = new Error(`Não foi possível aprovar: o nome RP "${roleplayName}" já está sendo usado por ${conflict.displayName}. Peça um nome diferente ao candidato.`);
      error.code = 'RP_NAME_DUPLICATE';
      throw error;
    }
    await member.roles.add(process.env.APPROVED_ROLE_ID, `Whitelist aprovada por ${interaction.user.tag}`);
    if (member.roles.cache.has(REMOVE_ON_APPROVAL_ROLE_ID)) {
      await member.roles.remove(REMOVE_ON_APPROVAL_ROLE_ID, `Whitelist aprovada por ${interaction.user.tag}`);
    }
    try {
      if (roleplayName) await member.setNickname(roleplayName, `Whitelist aprovada por ${interaction.user.tag}`);
    } catch (error) {
      console.warn('Whitelist aprovada, mas não foi possível definir o apelido:', error.message);
      submission.nicknameUpdateFailed = true;
    }
    try {
      const robloxResult = await acceptRobloxGroupRequest(submission.answers[0]?.trim());
      submission.robloxGroupStatus = robloxResult.status;
      submission.robloxUserId = robloxResult.userId;
      submission.robloxUsername = robloxResult.username;
      delete submission.robloxGroupError;
    } catch (error) {
      console.warn('Whitelist aprovada, mas não foi possível aceitar a solicitação do grupo Roblox:', error.message);
      submission.robloxGroupStatus = 'failed';
      submission.robloxGroupError = error.message;
    }
    submission.status = 'approved';
  } else if (action === 'reject') {
    submission.status = 'rejected';
  } else {
    throw new Error('Decisão inválida.');
  }

  submission.reviewedBy = interaction.user.id;
  submission.reviewedAt = new Date().toISOString();
  saveData();
  const logChannel = await client.channels.fetch(LOG_CHANNEL_ID);
  const logMessage = submission.logMessageId ? await logChannel.messages.fetch(submission.logMessageId).catch(() => null) : null;
  const resultComponents = reviewedMessageComponents(submission);
  if (logMessage) {
    await logMessage.edit({ ...v2([container(resultComponents, submission.status === 'approved' ? 0x57f287 : 0xed4245)]) });
  } else {
    console.warn(`Mensagem de log da candidatura ${submission.id} não foi encontrada.`);
  }
  try {
    const user = await client.users.fetch(submission.userId);
    const message = submission.status === 'approved'
      ? `Sua whitelist foi aprovada! Você recebeu o cargo de acesso e seu apelido foi definido com o nome do personagem.${submission.nicknameUpdateFailed ? ' A equipe precisa ajustar o apelido manualmente por causa das permissões do bot.' : ''}${submission.robloxGroupStatus === 'accepted' ? ' Sua solicitação para entrar no grupo Roblox também foi aceita.' : submission.robloxGroupStatus === 'not_configured' ? ' A entrada automática no grupo Roblox ainda não está configurada.' : ' A equipe precisa verificar manualmente sua solicitação no grupo Roblox.'}\n\n**Motivo:** ${submission.reason}`
      : `Sua whitelist não foi aprovada desta vez.\n\n**Motivo:** ${submission.reason}`;
    await user.send(v2([container([txt('## Resultado da whitelist'), sep(), txt(message)], submission.status === 'approved' ? 0x57f287 : 0xed4245)]));
  } catch (error) {
    console.warn('Não foi possível enviar o resultado por DM:', error.message);
  }
}

client.on('messageCreate', async (message) => {
  if (message.author.bot || message.guild) return;
  const session = data.pending[message.author.id];
  if (!session) return;
  if (Date.now() >= (session.lastQuestionAt || session.startedAt) + APPLICATION_TIMEOUT_MS) {
    await expireApplication(message.author.id, session);
    return;
  }
  const answer = message.content.trim();
  if (!answer) return message.reply('Não consegui ler essa resposta. Envie texto, por favor.');
  if (session.answers.length === 2 && answer.length > 32) return message.reply('O nome do personagem deve ter até 32 caracteres para ser usado como apelido no servidor. Envie uma versão mais curta.');
  if (answer.length > 250) return message.reply('A resposta deve ter até 250 caracteres. Resuma e envie novamente, por favor.');
  if (answer.toLowerCase() === 'cancelar') {
    clearApplicationExpiry(message.author.id);
    await updateProgressLog(session, 'cancelled');
    delete data.pending[message.author.id];
    saveData();
    return message.reply('Candidatura cancelada. Quando quiser, comece novamente pelo painel do servidor.');
  }
  if (session.answers.length === 2) {
    try {
      const guild = await client.guilds.fetch(session.guildId);
      const conflict = await findRoleplayNameConflict(guild, answer, message.author.id);
      if (conflict) return message.reply(`Esse nome e sobrenome já está sendo usado por **${conflict.displayName}** no servidor. Envie outro nome para seu personagem.`);
    } catch (error) {
      console.error('Não consegui verificar nomes do servidor:', error);
      return message.reply('Não consegui conferir os nomes do servidor agora. Tente enviar novamente em alguns segundos.');
    }
  }
  session.answers.push(answer);
  saveData();
  try {
    if (session.answers.length < (session.questions || QUESTIONS).length) {
      await updateProgressLog(session, 'in_progress');
      await sendQuestion(message.author, session);
    }
    else await finishApplication(message.author, session);
  } catch (error) {
    console.error('Erro durante candidatura:', error);
    await message.reply('Tive um problema ao encaminhar sua candidatura. Avise a equipe do servidor.');
  }
});

client.on('interactionCreate', async (interaction) => {
  try {
    if (interaction.isStringSelectMenu() && interaction.customId === 'wl:start') {
      await startApplication(interaction);
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('wl:retry-roblox:')) {
      const id = interaction.customId.split(':')[2];
      const submission = data.submissions[id];
      if (!submission || submission.status !== 'approved') return interaction.reply({ content: 'Não encontrei uma candidatura aprovada para tentar novamente.', ephemeral: true });
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return interaction.reply({ content: 'Somente a equipe administrativa pode fazer essa tentativa.', ephemeral: true });
      await interaction.deferUpdate();
      try {
        const result = await acceptRobloxGroupRequest(submission.answers[0]?.trim());
        submission.robloxGroupStatus = result.status;
        submission.robloxUserId = result.userId;
        submission.robloxUsername = result.username;
        delete submission.robloxGroupError;
      } catch (error) {
        submission.robloxGroupStatus = 'failed';
        submission.robloxGroupError = error.message;
      }
      saveData();
      const logChannel = await client.channels.fetch(LOG_CHANNEL_ID);
      const logMessage = submission.logMessageId ? await logChannel.messages.fetch(submission.logMessageId).catch(() => null) : null;
      const payload = { ...v2([container(reviewedMessageComponents(submission), 0x57f287)]) };
      if (logMessage) await logMessage.edit(payload);
      else await interaction.message.edit(payload);
      await interaction.followUp({
        content: submission.robloxGroupStatus === 'accepted'
          ? `Solicitação de ${submission.robloxUsername} aceita no grupo Roblox.`
          : `Não consegui aceitar no grupo: ${submission.robloxGroupError || 'a integração Roblox ainda não está configurada.'}`,
        ephemeral: true,
      });
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('wl:decision:')) {
      const [, , action, id] = interaction.customId.split(':');
      const submission = data.submissions[id];
      if (!submission) return interaction.reply({ content: 'Esta candidatura não foi encontrada.', ephemeral: true });
      if (!canReviewWhitelist(interaction)) return interaction.reply({ content: 'Somente a equipe administrativa pode avaliar candidaturas.', ephemeral: true });
      if (submission.status !== 'pending') return interaction.reply({ content: 'Esta candidatura já foi avaliada.', ephemeral: true });
      if (action !== 'approve' && action !== 'reject') return;
      const reasonInput = new TextInputBuilder()
        .setCustomId('reason')
        .setLabel('Motivo da decisão')
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder(action === 'approve' ? 'Explique por que a candidatura foi aceita' : 'Explique por que a candidatura foi recusada')
        .setMinLength(3)
        .setMaxLength(200)
        .setRequired(true);
      const modal = new ModalBuilder()
        .setCustomId(`wl:decision:${action}:${id}`)
        .setTitle(action === 'approve' ? 'Aceitar candidatura' : 'Recusar candidatura')
        .addComponents(new ActionRowBuilder().addComponents(reasonInput));
      await interaction.showModal(modal);
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('wl:quick:')) {
      const [, , action, id] = interaction.customId.split(':');
      const submission = data.submissions[id];
      if (!submission) return interaction.reply({ content: 'Esta candidatura não foi encontrada.', ephemeral: true });
      if (!canReviewWhitelist(interaction)) return interaction.reply({ content: 'Somente a equipe administrativa pode avaliar candidaturas.', ephemeral: true });
      if (submission.status !== 'pending') return interaction.reply({ content: 'Esta candidatura já foi avaliada.', ephemeral: true });
      if (action !== 'approve' && action !== 'reject') return;
      await interaction.deferUpdate();
      await applyWhitelistDecision(interaction, submission, action, '');
      await interaction.followUp({
        content: `Candidatura ${action === 'approve' ? 'aceita' : 'recusada'} sem motivo.`,
        ephemeral: true,
      });
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('wl:decision:')) {
      const [, , action, id] = interaction.customId.split(':');
      const submission = data.submissions[id];
      if (!submission) return interaction.reply({ content: 'Esta candidatura não foi encontrada.', ephemeral: true });
      if (!canReviewWhitelist(interaction)) return interaction.reply({ content: 'Somente a equipe administrativa pode avaliar candidaturas.', ephemeral: true });
      if (submission.status !== 'pending') return interaction.reply({ content: 'Esta candidatura já foi avaliada.', ephemeral: true });
      await interaction.deferReply({ ephemeral: true });
      await applyWhitelistDecision(interaction, submission, action, interaction.fields.getTextInputValue('reason').trim());
      await interaction.editReply({ content: `Candidatura ${submission.status === 'approved' ? 'aceita' : 'recusada'} e registro atualizado.` });
    }
  } catch (error) {
    console.error('Erro de interação:', error);
    const response = {
      content: error.code === 'RP_NAME_DUPLICATE'
        ? error.message
        : 'Ocorreu um erro. Confira a configuração e as permissões do bot.',
      ephemeral: true,
    };
    if (interaction.deferred || interaction.replied) await interaction.followUp(response).catch(() => {});
    else await interaction.reply(response).catch(() => {});
  }
});

client.once('ready', () => console.log(`Conectado como ${client.user.tag}`));
client.once('ready', () => removeWhitelistCommand().catch((error) => console.error('Falha ao remover /whitelist:', error)));
client.once('ready', () => ensurePanel().catch((error) => console.error('Falha ao publicar painel automático:', error)));
client.once('ready', () => refreshRobloxRetryButtons().catch((error) => console.error('Falha ao atualizar botões Roblox nos logs:', error)));
client.once('ready', () => refreshPendingReviewButtons().catch((error) => console.error('Falha ao atualizar botões de análise nos logs:', error)));
client.once('ready', () => restoreApplicationExpiryTimers().catch((error) => console.error('Falha ao restaurar prazos das whitelists:', error)));
client.login(process.env.DISCORD_TOKEN);
