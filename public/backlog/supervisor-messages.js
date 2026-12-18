(function () {
  let root = null;
  let state = { canImport: false, orderType: "address", base: { rows: [], stores: {} }, directory: {} };
  let supervisorOrderType = "address";
  let contacts = {};
  let contactsLoaded = false;
  let contactsLoading = false;

  const $ = (selector) => root?.querySelector(selector);
  const regions = ["Regional Regilane", "Regional Guilherme", "Regional Luanna"];
  const coordinators = {
    "Regional Regilane": "Regilane",
    "Regional Guilherme": "Guilherme",
    "Regional Luanna": "Luanna",
  };
  const brazilTime = (value, withTime = true) => new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo", dateStyle: "short", ...(withTime ? { timeStyle: "short" } : {}),
  }).format(value ? new Date(value) : new Date());
  const brazilDate = (value) => {
    const raw = String(value || "").trim();
    const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const local = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    const normalized = iso ? `${iso[1]}-${iso[2]}-${iso[3]}` : local ? `${local[3]}-${local[2]}-${local[1]}` : "";
    if (!normalized) return raw || "Data não informada";
    return new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC", dateStyle: "short" }).format(new Date(`${normalized}T12:00:00Z`));
  };
  const digitsOnly = (value) => String(value || "").replace(/\D/g, "");
  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);

  async function loadContacts() {
    if (contactsLoaded || contactsLoading || !state.canImport) return;
    contactsLoading = true;
    try {
      const response = await fetch("/api/portal-supervisors", { cache: "no-store", credentials: "same-origin" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Não foi possível carregar os contatos.");
      contacts = Object.fromEntries((data.contacts || []).map((contact) => [contact.regional, contact]));
      contactsLoaded = true;
      const region = $("#supervisorRegional")?.value;
      if (region && contacts[region]) fillContact(region);
      render();
    } catch (error) {
      if ($("#supervisorContactStatus")) $("#supervisorContactStatus").textContent = error.message || "Falha ao carregar contatos.";
    } finally {
      contactsLoading = false;
    }
  }

  function coordinatorForRegion(region) {
    return coordinators[region] || "";
  }

  function selectedImportAt() {
    const importsByType = state.base.importsByType;
    return importsByType
      ? importsByType[supervisorOrderType]?.importedAt || ""
      : state.base.importedAt;
  }

  function selectedModality() {
    return supervisorOrderType === "pickup" ? "Retirada" : "Entrega";
  }

  function fillContact(region) {
    const saved = contacts[region];
    $("#supervisorName").value = saved?.supervisorName || coordinatorForRegion(region);
    $("#supervisorPhone").value = saved?.phone || "";
    $("#supervisorEmail").value = saved?.email || "";
    $("#supervisorContactStatus").textContent = saved
      ? `Contato salvo · ${brazilTime(saved.updatedAt)}`
      : "Informe WhatsApp e/ou e-mail. O contato será salvo para os próximos envios.";
  }

  function storeList(region) {
    const stores = new Map();
    for (const [id, item] of Object.entries(state.directory || {})) {
      if (!id.startsWith("pending-") && item.regional === region) stores.set(id, item.unit || state.base.stores?.[id] || id);
    }
    for (const [id, name] of Object.entries(state.base.stores || {})) {
      if (state.directory?.[id]?.regional === region) stores.set(id, state.directory[id].unit || name || id);
    }
    return [...stores].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
  }

  function backlogByStore(region) {
    const rows = state.base.rows || [];
    return storeList(region).map((store) => {
      const orders = rows.filter((row) => state.isUnbilled(row) && state.code(row.channel) === store.id
        && state.matchesType(row, supervisorOrderType));
      const delivery = orders.filter((row) => state.matchesType(row, "address")).length;
      const pickup = orders.filter((row) => state.matchesType(row, "pickup")).length;
      const other = orders.length - delivery - pickup;
      const lateByDate = new Map();
      orders.filter((row) => state.isOverdue?.(row)).forEach((row) => lateByDate.set(row.date, (lateByDate.get(row.date) || 0) + 1));
      return {
        ...store, total: orders.length, delivery, pickup, other,
        overdueDates: [...lateByDate.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      };
    });
  }

  function drawImage(region, supervisor, stores) {
    const canvas = $("#supervisorCanvas");
    if (!canvas) return;
    const context = canvas.getContext("2d");
    const width = 1400, header = 230, footer = 54, dateLineHeight = 25;
    context.font = "15px Segoe UI, Arial";
    const dateLines = stores.map((store) => {
      if (!store.overdueDates.length) return [];
      const lines = [];
      let line = [], lineWidth = 0;
      for (const [date, count] of store.overdueDates) {
        const label = `${brazilDate(date)} · ${count} pedido${count === 1 ? "" : "s"}`;
        const chipWidth = context.measureText(label).width + 30;
        if (line.length && lineWidth + chipWidth > width - 300) { lines.push(line); line = []; lineWidth = 0; }
        line.push({ label, width: chipWidth });
        lineWidth += chipWidth + 10;
      }
      if (line.length) lines.push(line);
      return lines;
    });
    const rowHeights = dateLines.map((lines) => 70 + Math.max(1, lines.length) * 26);
    canvas.width = width;
    canvas.height = header + rowHeights.reduce((sum, height) => sum + height, 0) + footer;
    context.fillStyle = "#f3f7fb";
    context.fillRect(0, 0, width, canvas.height);
    context.fillStyle = "#132c42";
    context.fillRect(0, 0, width, 175);
    context.fillStyle = "#70d0ff";
    context.font = "bold 16px Segoe UI, Arial";
    context.fillText("SFERA  /  PORTAL DE PEDIDOS", 38, 38);
    const modality = selectedModality().toLocaleUpperCase("pt-BR");
    const badgeText = `TIPO DO BACKLOG: ${modality}`;
    context.font = "bold 15px Segoe UI, Arial";
    const badgeWidth = context.measureText(badgeText).width + 32;
    context.fillStyle = "#168dcc";
    context.beginPath();
    context.roundRect(width - badgeWidth - 38, 20, badgeWidth, 38, 10);
    context.fill();
    context.fillStyle = "#fff";
    context.textAlign = "center";
    context.fillText(badgeText, width - badgeWidth / 2 - 38, 45);
    // O alinhamento central do selo não pode vazar para os textos do cabeçalho.
    context.textAlign = "left";
    context.fillStyle = "#fff";
    context.font = "bold 32px Segoe UI, Arial";
    context.fillText("Backlog por loja", 38, 88);
    context.font = "17px Segoe UI, Arial";
    context.fillStyle = "#d2e2ed";
    context.fillText(`${region} · ${supervisor}`, 38, 126, 1300);
    const selectedAt = selectedImportAt();
    const importedAt = selectedAt ? brazilTime(selectedAt) : "Sem importação registrada";
    const total = stores.reduce((sum, store) => sum + store.total, 0);
    context.fillText(`${selectedModality()} · Atualização: ${importedAt} · ${stores.length} lojas · ${total} pedidos em aberto`, 38, 151, 1300);
    const tableTop = 185;
    context.fillStyle = "#dce8f2";
    context.fillRect(25, tableTop, width - 50, 40);
    context.fillStyle = "#40566b";
    context.font = "bold 12px Segoe UI, Arial";
    context.textAlign = "left";
    [["LOJA", 42], ["EM ABERTO", 690], ["ATRASADOS", 895], ["DATAS DE CAPTAÇÃO", 1010]]
      .forEach(([label, x]) => context.fillText(label, x, tableTop + 25));
    let y = header;
    for (const [index, store] of stores.entries()) {
      const rowHeight = rowHeights[index];
      context.fillStyle = index % 2 ? "#fff" : "#f8fbfe";
      context.fillRect(25, y, width - 50, rowHeight);
      context.fillStyle = "#193d5b";
      context.font = "bold 15px Segoe UI, Arial";
      context.textAlign = "left";
      context.fillText(`${store.id} · ${store.name}`, 42, y + 31, 560);
      context.fillStyle = "#193d5b";
      context.font = "bold 17px Segoe UI, Arial";
      context.textAlign = "center";
      context.fillText(String(store.total), 720, y + 31);
      context.fillStyle = store.overdueDates.length ? "#b3483f" : "#27846f";
      context.fillText(String(store.overdueDates.reduce((sum, [, count]) => sum + count, 0)), 930, y + 31);
      context.textAlign = "left";
      if (!dateLines[index].length) {
        context.font = "13px Segoe UI, Arial";
        context.fillStyle = "#60758a";
        context.fillText("Sem pedidos atrasados", 42, y + 57);
      } else {
        context.font = "bold 11px Segoe UI, Arial";
        context.fillStyle = "#40566b";
        context.fillText("DATAS DE CAPTAÇÃO:", 42, y + 55);
        dateLines[index].forEach((line, lineIndex) => {
          let x = 250;
          const chipY = y + 78 + lineIndex * 26;
          for (const chip of line) {
            context.fillStyle = "#fff0ed";
            context.beginPath();
            context.roundRect(x, chipY - 17, chip.width, 22, 6);
            context.fill();
            context.fillStyle = "#a63f38";
            context.font = "bold 13px Segoe UI, Arial";
            context.fillText(chip.label, x + 12, chipY - 2);
            x += chip.width + 10;
          }
        });
      }
      y += rowHeight;
    }
    context.fillStyle = "#718096";
    context.font = "12px Segoe UI, Arial";
    context.textAlign = "left";
    context.fillText(`Gerado em ${brazilTime(new Date())}`, 38, canvas.height - 18);
  }

  function render() {
    if (!root || !state.canImport) return;
    const region = $("#supervisorRegional")?.value || "";
    const supervisor = $("#supervisorName")?.value.trim() || "";
    const stores = region ? backlogByStore(region) : [];
    const total = stores.reduce((sum, store) => sum + store.total, 0);
    const modality = selectedModality().toLocaleLowerCase("pt-BR");
    const importedAt = selectedImportAt();
    const importedDate = importedAt ? new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short" }).format(new Date(importedAt)) : "";
    const importedTime = importedAt ? new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" }).format(new Date(importedAt)) : "";
    $("#supervisorSummary").textContent = region
      ? `${stores.length} loja(s) na regional · ${total} pedido(s) em aberto de ${modality} na última importação dessa modalidade.`
      : "Selecione uma regional para visualizar o backlog.";
    $("#supervisorTypeActive").textContent = `Exibindo: ${selectedModality()}`;
    root.querySelectorAll("[data-supervisor-type]").forEach((button) => {
      const active = button.dataset.supervisorType === supervisorOrderType;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    $("#supervisorMessage").value = region && supervisor && importedAt
      ? `Olá, ${supervisor}. Segue o backlog de ${modality} da ${region}, com os pedidos em aberto e as datas dos que estão atrasados (mais de 3 dias úteis sem faturamento ou cancelamento). Atualizado em ${importedDate} às ${importedTime}.`
      : "";
    $("#supervisorImageTitle").textContent = region ? `Backlog · ${region} · ${stores.length} lojas` : "Situação do backlog";
    if (region) drawImage(region, supervisor || "Supervisor(a)", stores);
    const phone = digitsOnly($("#supervisorPhone")?.value);
    const email = String($("#supervisorEmail")?.value || "").trim();
    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    const ready = Boolean(region && supervisor && stores.length && importedAt);
    $("#sendSupervisorMessage").disabled = !ready || ![10, 11, 12, 13].includes(phone.length);
    $("#sendSupervisorEmail").disabled = !ready || !validEmail;
  }

  async function saveContact(region, supervisorName, phone, email) {
    const response = await fetch("/api/portal-supervisors", {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json", "x-sfera-supervisor-contact": "save" },
      body: JSON.stringify({ regional: region, supervisorName, phone, email }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Não foi possível salvar o contato.");
    contacts[region] = { ...data.contact, updatedAt: new Date().toISOString() };
    return data.contact;
  }

  async function imageBlob() {
    const canvas = $("#supervisorCanvas");
    const image = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!image) throw new Error("Não foi possível gerar a imagem do backlog.");
    return image;
  }

  function downloadImage(image, region) {
    const url = URL.createObjectURL(image);
    const link = document.createElement("a");
    link.href = url;
    link.download = `backlog-${region.toLocaleLowerCase("pt-BR").replace(/[^a-z0-9]+/g, "-")}-${new Date().toISOString().slice(0, 10)}.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function sendWhatsApp() {
    if (!state.canImport) return;
    const region = $("#supervisorRegional").value;
    const supervisorName = $("#supervisorName").value.trim();
    const digits = digitsOnly($("#supervisorPhone").value);
    const email = String($("#supervisorEmail").value || "").trim();
    if (!region || !supervisorName || ![10, 11, 12, 13].includes(digits.length)) return;
    const whatsapp = window.open("about:blank", "_blank");
    if (!whatsapp) { window.alert("Permita a abertura de pop-ups para preparar o WhatsApp."); return; }
    const button = $("#sendSupervisorMessage"); button.disabled = true;
    try {
      const contact = await saveContact(region, supervisorName, digits, email);
      const image = await imageBlob();
      let copied = false;
      try {
        if (navigator.clipboard?.write && window.ClipboardItem) {
          await navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
          copied = true;
        }
      } catch { /* Baixa a imagem quando a cópia não estiver disponível. */ }
      if (!copied) downloadImage(image, region);
      whatsapp.location.href = `https://wa.me/${contact.phone}?text=${encodeURIComponent($("#supervisorMessage").value)}`;
      $("#supervisorContactStatus").textContent = "Contato salvo. A legenda está pronta; anexe a imagem no WhatsApp.";
      if (root.SferaToast) root.SferaToast(copied ? "Imagem copiada. Cole no WhatsApp junto da legenda." : "Imagem baixada. Anexe o PNG no WhatsApp.");
    } catch (error) {
      whatsapp.close();
      $("#supervisorContactStatus").textContent = error.message || "Não foi possível preparar a mensagem.";
    } finally { render(); }
  }

  async function sendEmail() {
    if (!state.canImport) return;
    const region = $("#supervisorRegional").value;
    const supervisorName = $("#supervisorName").value.trim();
    const email = String($("#supervisorEmail").value || "").trim();
    const digits = digitsOnly($("#supervisorPhone").value);
    if (!region || !supervisorName || !email) return;
    const emailWindow = window.open("about:blank", "_blank");
    if (!emailWindow) { window.alert("Permita a abertura de pop-ups para preparar o e-mail."); return; }
    const button = $("#sendSupervisorEmail"); button.disabled = true;
    try {
      await saveContact(region, supervisorName, digits, email);
      const image = await imageBlob();
      downloadImage(image, region);
      const importedAt = selectedImportAt();
      const modality = selectedModality();
      const subject = `Backlog ${modality} · ${region} · ${brazilTime(importedAt, false)}`;
      const body = $("#supervisorMessage").value + "\n\nA imagem do backlog foi baixada. Anexe o arquivo PNG antes de enviar este e-mail.";
      emailWindow.location.href = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      $("#supervisorContactStatus").textContent = "Rascunho de e-mail aberto e imagem baixada. Anexe o PNG antes de enviar.";
      if (root.SferaToast) root.SferaToast("Rascunho aberto. Anexe o PNG baixado antes de enviar o e-mail.");
    } catch (error) {
      emailWindow.close();
      $("#supervisorContactStatus").textContent = error.message || "Não foi possível preparar o e-mail.";
    } finally { render(); }
  }

  window.SferaSupervisorMessagesMount = function (portalRoot) {
    root = portalRoot;
    root.querySelectorAll("[data-supervisor-type]").forEach((button) => {
      button.onclick = () => {
        supervisorOrderType = button.dataset.supervisorType === "pickup" ? "pickup" : "address";
        render();
      };
    });
    $("#supervisorRegional").onchange = () => {
      fillContact($("#supervisorRegional").value);
      render();
    };
    $("#supervisorName").oninput = render;
    $("#supervisorPhone").oninput = render;
    $("#supervisorEmail").oninput = render;
    $("#sendSupervisorMessage").onclick = sendWhatsApp;
    $("#sendSupervisorEmail").onclick = sendEmail;
    window.SferaSupervisorMessagesAccess(false);
  };

  window.SferaSupervisorMessagesAccess = function (allowed) {
    if (!root) return;
    state.canImport = Boolean(allowed);
    const nav = $("[data-view=messages]");
    const section = $("#messagesView");
    if (nav) nav.hidden = !state.canImport;
    if (!state.canImport) {
      if (section) section.hidden = true;
      contacts = {};
      contactsLoaded = false;
    } else loadContacts();
  };

  window.SferaSupervisorMessagesUpdate = function (next) {
    state = { ...state, ...next };
    if (state.canImport) render();
  };
})();
