(() => {
  "use strict";
  const api = acquireVsCodeApi();
  const app = document.getElementById("app");
  const feedback = document.getElementById("feedback");
  const $ = id => document.getElementById(id);
  const node = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  };
  function icon(name) {
    const i = node("i", "codicon codicon-" + name);
    i.setAttribute("aria-hidden", "true");
    return i;
  }
  function button(title, glyph, action, style = "") {
    const el = node("button", style);
    el.type = "button";
    el.append(icon(glyph));
    el.title = title;
    el.setAttribute("aria-label", title);
    if (!style.includes("compact")) el.append(node("span", "", title));
    el.onclick = action;
    return el;
  }
  const empty = (glyph, title, detail) => {
    const box = node("div", "empty");
    box.append(icon(glyph), node("strong", "", title), node("p", "", detail));
    return box;
  };
  let state = "Connecting", password = "", local = true, latency, room = "", user, busy = false;
  let rooms = [], members = [], events = [], files = [], peers = [];
  let tab = "chat", draft, timer, query = "", memberQuery = "", refreshTimer;
  const current = () => rooms.find(item => item.id === room);
  const owner = () => current()?.role === "owner";
  const writable = () => owner() || current()?.role === "editor";
  const matches = text => text.toLowerCase().includes(query);
  const dirty = () => draft && draft.text !== draft.base;
  function notify(text, error = false, progress = false) {
    clearTimeout(timer);
    feedback.className = error ? "error" : "";
    feedback.replaceChildren(icon(error ? "warning" : progress ? "sync" : "check"), node("span", "", text));
    feedback.hidden = false;
    if (!progress) timer = setTimeout(() => feedback.hidden = true, error ? 12000 : 4200);
  }
  function send(op, payload = {}) {
    if (busy && op === "leave" && !current()) {
      api.postMessage({ op });
      return;
    }
    if (busy) return notify("Wait for the current action to finish.", true);
    if (!["ready","retry","leave","create","join"].includes(op) && state !== "Online") return notify("Reconnect to continue. Your draft is still here.", true);
    busy = true;
    app.setAttribute("aria-busy", "true");
    api.postMessage({ op, room, ...payload });
  }
  function dialog(title, description, submit, action, join = false) {
    const modal = node("dialog");
    modal.setAttribute("aria-label", title);
    const form = node("form");
    form.append(node("h2", "", title), node("p", "", description));
    const passwordField = node("input");
    const idField = node("input");
    if (join) {
      const modes = node("div", "join-modes");
      const idLabel = node("label", "", "Workspace ID");
      const passwordLabel = node("label", "", "Workspace Password");
      idField.placeholder = "e.g. A1B2C3D4";
      idField.pattern = "[a-fA-F0-9]{8}";
      idField.title = "Enter the eight-character workspace ID";
      idField.oninput = () => { idField.value = idField.value.trim().toUpperCase(); };
      passwordField.type = "password";
      passwordField.required = true;
      for (const field of [passwordField, idField]) {
        field.autocomplete = "off";
        field.spellcheck = false;
      }
      idLabel.append(idField);
      passwordLabel.append(passwordField);
      const choose = useId => {
        only.setAttribute("aria-pressed", String(!useId));
        pair.setAttribute("aria-pressed", String(useId));
        idField.required = useId;
        if (useId) form.insertBefore(idLabel, passwordLabel);
        else idLabel.remove();
        (useId ? idField : passwordField).focus();
      };
      const only = button("Password", "key", () => choose(false));
      const pair = button("ID + Password", "id-badge", () => choose(true));
      modes.append(only, pair);
      form.append(modes, passwordLabel);
      choose(false);
    }
    const actions = node("footer");
    const ok = button(submit, "check", () => {}, "primary");
    ok.type = "submit";
    actions.append(button("Cancel", "close", () => modal.close()), ok);
    form.append(actions);
    modal.append(form);
    modal.onclose = () => modal.remove();
    form.onsubmit = event => {
      event.preventDefault();
      modal.close();
      action(passwordField.value.trim(), idField.required ? idField.value.trim() : undefined);
    };
    document.body.append(modal);
    modal.showModal();
    if (join) passwordField.focus();
  }
  function leave(action) {
    if (busy) return notify("Wait for the current action to finish.", true);
    const proceed = () => { draft = undefined; action(); };
    if (dirty()) dialog("Discard unsaved changes?", draft.path, "Discard", proceed);
    else proceed();
  }
  function status() {
    const badge = $("status");
    badge.className = state === "Online" ? "live" : "";
    badge.textContent = state + (state === "Online" && latency !== undefined ? " · " + latency + " ms" : "");
    badge.hidden = state === "Disconnected";
  }
  function workspaceGuide(active) {
    const guide = node(active ? "details" : "section", "workspace-guide");
    guide.append(node(active ? "summary" : "h3", "", "How to use"));
    const tip = (glyph, title, text) => {
      const row = node("div", "tip");
      const copy = node("p");
      copy.append(node("strong", "", title + " "), text);
      row.append(icon(glyph), copy);
      guide.append(row);
    };
    if (!active || owner()) tip("key", "Invite", "Send the password privately. New members can edit files.");
    if (!active) tip("link", "Join", "Paste the password. Choose ID + Password if you have both.");
    if (!active || writable()) tip("cloud-upload", "Share", "Choose File or Folder. Upload again after local edits.");
    if (active) tip("desktop-download", "Save", "Use the download icon to keep a local copy.");
    if (active && local) tip("info", "Local session", "Shared files disappear when the host closes this panel.");
    return guide;
  }

  function shell() {
    app.innerHTML = `<header><div class="brand"><i class="codicon codicon-organization"></i></div>
      <div><small>DevSnip Pro</small><h1>Shared Workspace</h1></div><div id="status" role="status"></div><div id="account"></div></header>
      <section id="content"></section>`;
    status();
    if (!user || !current()) {
      const card = node("section", "welcome panel");
      if (state === "Disconnected") {
        const actions = node("div", "start-actions");
        actions.append(
          button("Create Workspace", "add", () => send("create"), "primary"),
          button("Join Workspace", "link", () => dialog("Join Workspace", "Enter the password shared by your teammate.", "Join", (code, workspaceId) => send("join", { code, workspaceId }), true)));
        const network = node("div", "network");
        network.append(icon("device-desktop"), icon("folder-opened"), icon("device-desktop"));
        card.append(network, node("h2", "", "Share files with your team"),
          node("p", "", "Connect over the same Wi-Fi, LAN or team relay."), actions, workspaceGuide(false));
      } else {
        card.append(icon("sync"), node("h2", "", state === "Offline" ? "Reconnecting…" : "Connecting…"),
          button("Cancel", "close", () => send("leave")));
      }
      $("content").append(card);
      return;
    }
    document.querySelector("h1").textContent = current().name;
    $("account").append(button("Leave Workspace", "sign-out", () => {
      if (owner()) {
        const warning = dirty() ? "Your unsaved edits will be lost. " : "";
        const detail = local ? "Closing ends access for everyone and clears the shared files from this session." : "This closes the workspace for everyone and expires its password.";
        dialog("Close this workspace?", warning + detail, "Close Workspace", () => send("leave"));
      } else leave(() => send("leave"));
    }, "danger"));
    $("content").innerHTML = `<div class="bar"><div class="search"><i class="codicon codicon-search"></i><input id="search" aria-label="Search this workspace" placeholder="Search files, members and messages"><kbd>⌘ / Ctrl K</kbd></div><div id="access"></div></div>
      <div id="body"></div>`;
    $("search").value = query;
    $("search").oninput = event => {
      query = event.target.value.toLowerCase().trim();
      project(); feed(); people();
    };
    const idLabel = node("div", "workspace-id");
    idLabel.append(node("small", "", "Workspace ID"), node("code", "", room.slice(0, 8).toUpperCase()));
    const identity = node("div", "credential");
    identity.append(idLabel, button("Copy ID", "copy", () => send("copyId")));
    $("access").append(identity);
    if (owner()) {
      const label = node("div", "password");
      label.append(node("small", "", local ? "Workspace Password · Keep this panel open" : "Workspace Password"), node("code", "", password));
      const invitation = node("div", "credential");
      invitation.append(label, button("Copy Password", "copy", () => send("copyPassword"), "primary"));
      $("access").append(invitation);
    }
    document.querySelector(".bar").append(workspaceGuide(true));
    body();
  }
  function body() {
    const area = $("body");
    area.innerHTML = `<section class="panel project"><div class="heading"><h2>Project files</h2><div id="uploads"></div></div><div id="files"></div><div id="editor"></div></section>
      <aside><section class="panel"><div class="heading"><h2 id="count">Members</h2></div><input id="memberSearch" placeholder="Find a member" aria-label="Find a member"><div id="members"></div></section>
      <section class="panel"><div id="tabs"></div><div id="feed"></div><div id="composer"></div></section></aside>`;
    $("memberSearch").value = memberQuery;
    $("memberSearch").oninput = event => { memberQuery = event.target.value.toLowerCase(); people(); };
    if (writable()) $("uploads").append(button("File", "cloud-upload", () => send("share")), button("Folder", "new-folder", () => send("folder")));
    project();
    editor();
    people();
    conversation();
  }
  function project() {
    const list = $("files");
    list.replaceChildren();
    const found = files.filter(f => matches(f.path)).sort((a,b) => a.path.localeCompare(b.path));
    if (!found.length) list.append(empty("files", files.length ? "No matching files" : "No files yet", files.length ? "Try a shorter search." : writable() ? "Choose File or Folder above to share a copy." : "Files shared by editors will appear here."));
    function appendBatch(start) {
      for (const item of found.slice(start, start + 100)) {
        const row = node("div", "file");
        const large = item.bytes > 2097152;
        const open = button(item.path, large ? "file" : "file-code",
          () => large ? send("download", item) : leave(() => send("read", item)), "plain");
        if (large) open.title = "Download " + item.path;
        const actions = node("div", "actions");
        actions.append(button("Download " + item.path, "desktop-download", () => send("download", item), "compact"));
        if (writable()) actions.append(button("Delete " + item.path, "trash", () => send("delete", item), "compact danger"));
        row.oncontextmenu = event => {
          event.preventDefault();
          const menu = node("dialog", "context");
          menu.append(node("strong", "", item.path));
          for (const action of large ? actions.children : [open, ...actions.children]) {
            menu.append(button(action === open ? "Open" : action.title.replace(" " + item.path, ""),
              action.firstChild.className.split("codicon-")[1], () => { menu.close(); action.click(); }));
          }
          menu.append(button("Cancel", "close", () => menu.close()));
          menu.onclose = () => menu.remove();
          document.body.append(menu);
          menu.showModal();
        };
        const size = item.bytes >= 1048576 ? (item.bytes / 1048576).toFixed(1) + " MiB"
          : item.bytes < 1024 ? item.bytes + " B" : (item.bytes / 1024).toFixed(1) + " KiB";
        row.append(open, node("small", "", size), actions);
        list.append(row);
      }
      if (start + 100 < found.length) {
        const more = button("Show more files", "chevron-down", () => { more.remove(); appendBatch(start + 100); });
        list.append(more);
      }
    }
    appendBatch(0);
  }
  function editor() {
    const box = $("editor");
    box.replaceChildren();
    if (!draft || draft.room !== room) return;
    const head = node("div", "heading");
    const text = node("textarea");
    text.value = draft.text;
    text.spellcheck = false;
    text.setAttribute("aria-label", draft.path);
    text.readOnly = !writable();
    text.oninput = () => {
      const newline = draft.base.includes("\r\n") ? "\r\n" : "\n";
      draft.text = text.value.replace(/\n/g, newline);
    };
    const save = button("Save", "save", () => send("write", draft), "primary");
    save.id = "save";
    head.append(node("strong", "", draft.path));
    if (writable()) head.append(save);
    head.append(button("Close editor", "close", () => leave(editor), "compact"));
    const conflict = node("div", "conflict");
    conflict.id = "conflict";
    box.append(head, conflict, text);
    checkRevision();
  }
  function checkRevision() {
    if (!draft || !$("conflict")) return;
    const changed = files.find(f => f.path === draft.path)?.revision !== draft.revision;
    $("conflict").hidden = !changed;
    $("conflict").textContent = "The shared version changed. Copy your draft before reopening the file to merge.";
    if ($("save")) $("save").disabled = changed;
  }
  function refreshDocument() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if (!draft || dirty() || draft.room !== room || state !== "Online") return;
      const latest = files.find(f => f.path === draft.path);
      if (!latest || latest.revision === draft.revision) return;
      if (busy) return refreshDocument();
      send("refresh", { path: draft.path });
    }, 350);
  }
  function people() {
    const list = $("members");
    list.replaceChildren();
    const team = members.filter(m => m.role !== "pending" || owner());
    $("memberSearch").hidden = team.length < 5 && !memberQuery;
    $("count").textContent = "Members · " + team.filter(m => m.role !== "pending").length;
    for (const m of team.filter(m => matches(m.name) && m.name.toLowerCase().includes(memberQuery))) {
      const row = node("div", "person");
      const avatar = node("b", "avatar", Array.from(m.name)[0].toUpperCase());
      const info = node("div", "info");
      const online = m.beacon ? peers.includes(m.beacon) && m.id !== user.id ? "Nearby" : "Online" : "Offline";
      info.append(node("strong", "", m.name + (m.id === user.id ? " (you)" : "")), node("small", m.beacon ? "live" : "", online + " · " + m.role));
      row.append(avatar, info);
      if (owner() && m.id !== user.id) {
        const menu = node("select");
        menu.setAttribute("aria-label", "Access for " + m.name);
        menu.add(new Option("Access…", ""));
        for (const role of ["viewer","editor","remove"]) if (role !== m.role) menu.add(new Option(role === "remove" ? "Remove" : "Make " + role, role));
        menu.onchange = () => {
          if (menu.value) send("role", { role: menu.value, user: m.id, name: m.name });
          menu.value = "";
        };
        row.append(menu);
      }
      list.append(row);
    }
    if (!list.childElementCount) list.append(node("p", "", "No matching members"));
  }
  const messages = new Map();
  function conversation() {
    $("tabs").replaceChildren();
    for (const [kind, title, glyph] of [["chat","Chat","comment"],["snippet","Snippets","code"],["activity","Activity","history"]]) {
      $("tabs").append(button(title, glyph, () => { tab = kind; conversation(); }, kind === tab ? "selected" : "plain"));
    }
    feed();
    const composer = $("composer");
    composer.replaceChildren();
    if (tab === "activity") return;
    const input = node("textarea");
    const key = room + tab;
    input.placeholder = tab === "chat" ? "Message your team" : "Paste a code snippet";
    input.setAttribute("aria-label", input.placeholder);
    input.maxLength = tab === "chat" ? 4000 : 32000;
    input.value = messages.get(key) || "";
    input.oninput = () => messages.set(key, input.value);
    const submit = () => { if (input.value.trim()) send(tab, { body: input.value }); };
    input.onkeydown = e => {
      if (e.key === "Enter" && !e.isComposing && (e.metaKey || e.ctrlKey || (tab === "chat" && !e.shiftKey))) {
        e.preventDefault();
        submit();
      }
    };
    composer.append(input, button("Send", "send", submit, "primary compact"));
  }
  function feed() {
    const list = $("feed");
    list.replaceChildren();
    for (const item of events.filter(e => (query || e.kind === tab) && matches(e.author + " " + e.body))) {
      const row = node("article");
      const time = new Date(item.at);
      const stamp = node("small", "", time.toLocaleTimeString([], { hour:"2-digit", minute:"2-digit" }));
      stamp.title = time.toLocaleString();
      row.append(node("strong", "", item.author), stamp, node(item.kind === "snippet" ? "pre" : "p", "", item.body));
      list.append(row);
    }
    if (!list.childElementCount) list.append(empty("comment-discussion", query ? "No matches" : "Nothing here yet", query ? "Try a different search." : tab === "activity" ? "Workspace updates appear here." : "Start the conversation with your team."));
    list.scrollTop = list.scrollHeight;
  }
  window.addEventListener("message", ({ data: msg }) => {
    switch (msg.type) {
      case "done": busy = false; app.removeAttribute("aria-busy"); break;
      case "status":
        state = msg.state;
        if (state === "Disconnected") {
          user = undefined; members = []; files = []; events = []; rooms = []; room = "";
          password = ""; draft = undefined; query = ""; memberQuery = ""; latency = undefined; messages.clear();
        }
        if (!user || state === "Disconnected") shell();
        else status();
        if (msg.error) notify(msg.error, true);
        break;
      case "password":
        password = msg.password;
        local = msg.local;
        if (document.querySelector(".password code")) document.querySelector(".password code").textContent = password;
        break;
      case "latency": latency = msg.ms; status(); break;
      case "logout":
        feedback.hidden = true;
        user = undefined; room = ""; rooms = []; events = []; members = []; files = []; messages.clear();
        password = ""; draft = undefined; query = ""; memberQuery = ""; latency = undefined;
        state = "Disconnected"; shell(); break;
      case "directory":
        if (user?.id !== msg.user.id) messages.clear();
        if (draft && draft.user !== msg.user.id) draft = undefined;
        user = msg.user; rooms = msg.rooms;
        if (!current()) { room = ""; files = []; events = []; members = []; }
        shell(); break;
      case "snapshot":
        room = msg.room; members = msg.members; events = msg.events; files = msg.files;
        shell(); refreshDocument(); break;
      case "members": members = msg.members; people(); break;
      case "lan": peers = msg.peers; if ($("members")) people(); break;

      case "event":
        events = [...events.slice(-149), msg.event];
        if (query || tab === msg.event.kind) feed();
        else if (msg.event.kind !== "activity") notify(msg.event.author + " shared a " + (msg.event.kind === "chat" ? "message" : "snippet"));
        break;
      case "file":
      case "deleted":
        files = files.filter(f => f.path !== (msg.file?.path ?? msg.path));
        if (msg.file) files.push(msg.file);
        if (!timerProject) timerProject = setTimeout(() => {
          timerProject = undefined;
          if ($("files")) project();
        }, 160);
        checkRevision(); refreshDocument(); break;
      case "refresh":
        if (!draft || dirty() || msg.path !== draft.path || room !== msg.room) break;
        draft.base = draft.text = msg.text;
        draft.revision = msg.revision;
        editor();
        break;
      case "document":
      case "saved":
        if (room !== msg.room) break;
        draft = { user: user.id, room, path: msg.path, revision: msg.revision, base: msg.text, text: msg.type === "saved" ? draft?.text ?? msg.text : msg.text };
        editor();
        $("editor").scrollIntoView({ block: "nearest" });
        if (msg.type === "saved") notify("Changes saved");
        break;
      case "sent":
        if (room !== msg.room || messages.get(room + msg.kind) !== msg.body) break;
        messages.delete(room + msg.kind);
        if (tab === msg.kind && $("composer")?.firstChild?.value === msg.body) $("composer").firstChild.value = "";
        break;
      case "notice": case "progress": case "error": notify(msg.text, msg.type === "error", msg.type === "progress"); break;
    }
  });
  document.addEventListener("keydown", e => {
    if (!(e.metaKey || e.ctrlKey)) return;
    if (e.key.toLowerCase() === "k" && $("search")) { e.preventDefault(); $("search").focus(); }
    if (e.key.toLowerCase() === "s" && $("save")) { e.preventDefault(); $("save").click(); }
  });
  feedback.hidden = true;
  let timerProject;
  shell();
  send("ready");
})();
