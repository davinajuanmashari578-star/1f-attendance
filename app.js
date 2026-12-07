(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const config = window.APP_CONFIG || {};
  const toast = (message, isError = false) => {
    const el = $("toast");
    el.textContent = message;
    el.classList.remove("hidden", "error");
    if (isError) el.classList.add("error");
    clearTimeout(toast.timeout);
    toast.timeout = setTimeout(() => el.classList.add("hidden"), 5000);
  };

  $("year").textContent = new Date().getFullYear();

  if (!window.supabase || !config.SUPABASE_URL || !config.SUPABASE_KEY ||
      config.SUPABASE_URL.includes("PROJECT-REF") || config.SUPABASE_KEY.includes("GANTI")) {
    toast("Konfigurasi Supabase belum diisi. Buka config.js terlebih dahulu.", true);
    document.querySelectorAll("form button").forEach(button => button.disabled = true);
    return;
  }

  const db = window.supabase.createClient(config.SUPABASE_URL, config.SUPABASE_KEY);

  // ID acak disimpan di browser. Tidak dihapus saat logout.
  function getDeviceKey() {
    const storageKey = "khoz_attendance_device_key_v4";
    let key = localStorage.getItem(storageKey);
    if (!key) {
      if (!window.crypto || !crypto.getRandomValues) {
        throw new Error("Browser tidak mendukung identitas perangkat aman.");
      }
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      key = Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
      localStorage.setItem(storageKey, key);
    }
    return key;
  }

  let participantSession = null;
  let scanner = null;
  let selectedScanEvent = null;
  let qrEventId = null;
  let qrInterval = null;
  let qrExpiryTimer = null;
  let attendanceCache = [];

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
      "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
    })[char]);
  }

  function formatDate(value) {
    return new Date(value).toLocaleString("id-ID", {
      dateStyle: "medium", timeStyle: "short"
    });
  }

  function setLoading(form, loading) {
    const button = form.querySelector('button[type="submit"]');
    if (!button) return;
    if (!button.dataset.label) button.dataset.label = button.textContent;
    button.disabled = loading;
    button.textContent = loading ? "Memproses..." : button.dataset.label;
  }

  document.querySelectorAll(".tab").forEach(button => {
    button.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach(tab => tab.classList.toggle("active", tab === button));
      $("participantPanel").classList.toggle("hidden", button.dataset.tab !== "participantPanel");
      $("adminPanel").classList.toggle("hidden", button.dataset.tab !== "adminPanel");
    });
  });

  // ---------------- AUTO-FILL NAMA DARI 4 DIGIT NIM ----------------
  $("participantCode").addEventListener("input", async event => {
    const code = event.target.value.replace(/\D/g, "").slice(0, 4);
    event.target.value = code;
    const nameInput = $("participantName");

    if (code.length < 4) {
      nameInput.value = "";
      return;
    }

    nameInput.value = "Mencari nama...";
    try {
      const { data, error } = await db.rpc("lookup_participant_by_code", {
        p_code: code
      });
      if (error) throw error;

      if (data && data.ok) {
        nameInput.value = data.name;
      } else {
        nameInput.value = "";
        toast("4 digit NIM tidak ditemukan dalam daftar peserta.", true);
      }
    } catch (err) {
      nameInput.value = "";
      toast("Gagal memeriksa NIM.", true);
    }
  });

  // ---------------- PARTICIPANT LOGIN ----------------
  $("participantLoginForm").addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.currentTarget;
    setLoading(form, true);
    try {
      const name = $("participantName").value.trim();
      const code = $("participantCode").value.trim();

      if (!name || name === "Mencari nama...") {
        throw new Error("Nama peserta belum ditemukan. Pastikan 4 digit terakhir NIM sudah benar.");
      }

      const deviceKey = getDeviceKey();
      const { data, error } = await db.rpc("participant_login_with_device", {
        p_name: name,
        p_code: code,
        p_device_key: deviceKey
      });
      if (error) throw error;
      if (!data || !data.ok) throw new Error(data?.message || "Login peserta ditolak.");

      participantSession = {
        id: data.participant_id,
        name: data.participant_name,
        code,
        deviceKey
      };
      $("participantGreeting").textContent = `Halo, ${participantSession.name}`;
      $("participantLogin").classList.add("hidden");
      $("participantHome").classList.remove("hidden");
      await loadParticipantEvents();
    } catch (error) {
      toast(error.message || "Login peserta gagal.", true);
    } finally {
      setLoading(form, false);
    }
  });

  $("participantLogout").addEventListener("click", async () => {
    await stopScanner();
    participantSession = null;
    selectedScanEvent = null;
    $("participantCode").value = "";
    $("participantName").value = "";
    $("participantHome").classList.add("hidden");
    $("participantLogin").classList.remove("hidden");
    $("eventList").innerHTML = "";
  });

  async function loadParticipantEvents() {
    $("eventList").innerHTML = '<p class="helper">Memuat kegiatan...</p>';
    const { data, error } = await db.rpc("get_open_events");
    if (error) throw error;

    if (!data || data.length === 0) {
      $("eventList").innerHTML = '<p class="helper">Tidak ada jadwal absensi yang sedang aktif. Hubungi admin jika jadwal seharusnya sudah dibuka.</p>';
      return;
    }

    $("eventList").innerHTML = data.map(item => `
      <article class="event-card">
        <div>
          <h3>${escapeHtml(item.title)}</h3>
          <p>Mulai: ${formatDate(item.start_at)}<br>
          Batas terlambat: ${formatDate(item.late_after)}<br>
          Berakhir: ${formatDate(item.end_at)}</p>
        </div>
        <button class="button primary scan-button" type="button"
          data-id="${escapeHtml(item.id)}" data-title="${escapeHtml(item.title)}">Mulai Scan →</button>
      </article>
    `).join("");

    $("eventList").querySelectorAll(".scan-button").forEach(button => {
      button.addEventListener("click", () => {
        selectedScanEvent = { id: button.dataset.id, title: button.dataset.title };
        startScanner();
      });
    });
  }

  // ---------------- CAMERA SCANNER IN WEBSITE ----------------
  async function startScanner() {
    if (!window.Html5Qrcode) {
      toast("Library kamera gagal dimuat. Periksa koneksi internet lalu muat ulang.", true);
      return;
    }
    if (!window.isSecureContext) {
      toast("Kamera membutuhkan HTTPS. Buka website melalui GitHub Pages atau localhost.", true);
      return;
    }

    $("scannerMessage").textContent = `Scan QR untuk kegiatan: ${selectedScanEvent.title}`;
    $("scannerModal").showModal();

    const scanConfig = {
      fps: 10,
      qrbox: { width: 240, height: 240 },
      aspectRatio: 1.0
    };

    const onScanSuccess = async decodedText => {
      await stopScanner();
      if ($("scannerModal").open) $("scannerModal").close();
      await submitScannedQr(decodedText);
    };

    try {
      scanner = new Html5Qrcode("reader");

      try {
        await scanner.start(
          { facingMode: "environment" },
          scanConfig,
          onScanSuccess,
          () => {}
        );
      } catch (_) {
        const cameras = await Html5Qrcode.getCameras();
        if (!cameras || cameras.length === 0) {
          throw new Error("Kamera tidak ditemukan pada perangkat ini.");
        }
        const preferred = cameras.find(camera => /back|rear|environment/i.test(camera.label));
        const cameraId = preferred ? preferred.id : cameras[cameras.length - 1].id;

        await scanner.start(
          cameraId,
          scanConfig,
          onScanSuccess,
          () => {}
        );
      }
    } catch (error) {
      await stopScanner();
      if ($("scannerModal").open) $("scannerModal").close();
      toast(error.message || "Tidak dapat mengakses kamera. Izinkan kamera pada browser.", true);
    }
  }

  async function stopScanner() {
    if (scanner) {
      try {
        if (scanner.isScanning) await scanner.stop();
        await scanner.clear();
      } catch (_) { /* Kamera mungkin sudah berhenti */ }
      scanner = null;
    }
    $("reader").innerHTML = "";
  }

  $("closeScanner").addEventListener("click", async () => {
    await stopScanner();
    $("scannerModal").close();
  });
  $("cancelScanner").addEventListener("click", async () => {
    await stopScanner();
    $("scannerModal").close();
  });

  async function submitScannedQr(rawText) {
    if (!participantSession || !selectedScanEvent) {
      toast("Sesi peserta tidak ditemukan. Login kembali.", true);
      return;
    }

    try {
      let qr;
      try { qr = JSON.parse(rawText); }
      catch (_) { throw new Error("QR tidak dikenali. Pastikan memindai QR dari dashboard 1C Informatics Management."); }

      if (qr.app !== "1C_ATTENDANCE" || qr.v !== 3 ||
          qr.event_id !== selectedScanEvent.id || typeof qr.token !== "string") {
        throw new Error("QR tidak cocok dengan kegiatan yang dipilih.");
      }

      toast("QR terbaca. Memeriksa absensi...");
      const { data, error } = await db.rpc("submit_attendance_qr", {
        p_name: participantSession.name,
        p_code: participantSession.code,
        p_event_id: selectedScanEvent.id,
        p_qr_token: qr.token,
        p_device_key: participantSession.deviceKey
      });
      if (error) throw error;

      toast(`Absensi berhasil dicatat sebagai ${data.status}.`);
      await loadParticipantEvents();
    } catch (error) {
      toast(error.message || "Absensi gagal. Coba scan QR terbaru.", true);
    }
  }

  // ---------------- ADMIN AUTH ----------------
  $("adminLoginForm").addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.currentTarget;
    setLoading(form, true);
    try {
      const { error } = await db.auth.signInWithPassword({
        email: $("adminEmail").value.trim(),
        password: $("adminPassword").value
      });
      if (error) throw error;

      const { data: isAdmin, error: roleError } = await db.rpc("is_current_user_admin");
      if (roleError) throw roleError;
      if (!isAdmin) {
        await db.auth.signOut();
        throw new Error("Akun ini belum terdaftar sebagai admin.");
      }

      $("adminLogin").classList.add("hidden");
      $("adminHome").classList.remove("hidden");
      await loadAdminDashboard();
    } catch (error) {
      toast(error.message || "Login admin gagal.", true);
    } finally {
      setLoading(form, false);
    }
  });

  $("adminLogout").addEventListener("click", async () => {
    await stopQrDisplay();
    await db.auth.signOut();
    $("adminHome").classList.add("hidden");
    $("adminLogin").classList.remove("hidden");
  });

  // ---------------- ADMIN DASHBOARD ----------------
  async function loadAdminDashboard() {
    // Otomatis catat 'Alpha' bagi peserta aktif yang belum absen setelah batas waktu habis atau kegiatan ditutup
    const { error: syncError } = await db.rpc("sync_expired_event_absences");
    if (syncError) throw syncError;

    const [participants, events, attendance, deviceResult] = await Promise.all([
      db.from("participants").select("id,name,active").order("name"),
      db.from("events").select("id,title,start_at,late_after,end_at,is_open").order("start_at", { ascending: false }),
      db.from("attendance")
        .select("id,status,note,created_at,participants(name),events(title)")
        .order("created_at", { ascending: false }),
      db.rpc("admin_list_participant_devices")
    ]);

    for (const result of [participants, events, attendance, deviceResult]) {
      if (result.error) throw result.error;
    }

    attendanceCache = attendance.data || [];
    $("statParticipants").textContent = participants.data.length;
    $("statEvents").textContent = events.data.length;
    $("statAttendance").textContent = attendance.data.length;

    const deviceByParticipant = new Map((deviceResult.data || []).map(item => [item.participant_id, item]));
    $("participantsBody").innerHTML = participants.data.length
      ? participants.data.map(person => {
          const device = deviceByParticipant.get(person.id);
          const bound = Boolean(device?.bound_at);
          return `
            <tr>
              <td>${escapeHtml(person.name)}</td>
              <td><span class="status">${person.active ? "Aktif" : "Nonaktif"}</span></td>
              <td>
                <span class="status">${bound ? "Terikat" : "Belum terikat"}</span>
                <button class="action-button reset-device" type="button"
                  data-id="${escapeHtml(person.id)}" ${bound ? "" : "disabled"}>
                  Reset Perangkat
                </button>
              </td>
            </tr>
          `;
        }).join("")
      : '<tr><td colspan="3">Belum ada peserta.</td></tr>';

    $("participantsBody").querySelectorAll(".reset-device").forEach(button => {
      button.addEventListener("click", async () => {
        const participantId = button.dataset.id;
        if (!window.confirm("Reset ikatan perangkat peserta ini? Akun dapat didaftarkan ke perangkat baru setelah reset.")) return;
        try {
          button.disabled = true;
          const { data, error } = await db.rpc("admin_reset_participant_device", {
            p_participant_id: participantId
          });
          if (error) throw error;
          if (!data?.ok) throw new Error(data?.message || "Reset perangkat gagal.");
          await loadAdminDashboard();
          toast("Ikatan perangkat berhasil direset. Riwayat absensi tidak dihapus.");
        } catch (error) {
          toast(error.message || "Gagal reset perangkat.", true);
          button.disabled = false;
        }
      });
    });

    $("eventsBody").innerHTML = events.data.length
      ? events.data.map(item => `
        <tr>
          <td>${escapeHtml(item.title)}</td>
          <td>${formatDate(item.start_at)}<br>s.d. ${formatDate(item.end_at)}</td>
          <td><span class="status">${item.is_open ? "Dibuka" : "Ditutup"}</span></td>
          <td>
            <button class="action-button show-qr" data-id="${escapeHtml(item.id)}"
              data-title="${escapeHtml(item.title)}" ${item.is_open ? "" : "disabled"}>Tampilkan QR</button>
            <button class="action-button toggle-event" data-id="${escapeHtml(item.id)}"
              data-open="${item.is_open ? "true" : "false"}">${item.is_open ? "Tutup" : "Buka"}</button>
          </td>
        </tr>
      `).join("")
      : '<tr><td colspan="4">Belum ada kegiatan.</td></tr>';

    $("eventsBody").querySelectorAll(".show-qr").forEach(button => {
      button.addEventListener("click", () => startQrDisplay(button.dataset.id, button.dataset.title));
    });

    $("eventsBody").querySelectorAll(".toggle-event").forEach(button => {
      button.addEventListener("click", async () => {
        try {
          const nextState = button.dataset.open !== "true";
          const { error } = await db.from("events")
            .update({ is_open: nextState }).eq("id", button.dataset.id);
          if (error) throw error;
          await loadAdminDashboard();
          toast(nextState
            ? "Jadwal absensi dibuka."
            : "Jadwal absensi ditutup. Peserta yang belum absen otomatis dicatat Alpha.");
        } catch (error) {
          toast(error.message || "Gagal mengubah status kegiatan.", true);
        }
      });
    });

    $("attendanceBody").innerHTML = attendance.data.length
      ? attendance.data.map(record => `
        <tr>
          <td>${escapeHtml(record.participants?.name || "-")}</td>
          <td>${escapeHtml(record.events?.title || "-")}</td>
          <td><span class="status">${escapeHtml(record.status)}</span></td>
          <td>${formatDate(record.created_at)}</td>
          <td>
            <select class="status-select" data-record="${escapeHtml(record.id)}" aria-label="Pilih status">
              ${["Hadir","Terlambat","Izin","Sakit","Alpha"].map(status =>
                `<option value="${status}" ${record.status === status ? "selected" : ""}>${status}</option>`
              ).join("")}
            </select>
            <button class="action-button save-status" type="button" data-record="${escapeHtml(record.id)}">Simpan</button>
          </td>
        </tr>
      `).join("")
      : '<tr><td colspan="5">Belum ada absensi.</td></tr>';

    $("attendanceBody").querySelectorAll(".save-status").forEach(button => {
      button.addEventListener("click", async () => {
        const recordId = button.dataset.record;
        const select = $("attendanceBody").querySelector(`select[data-record="${recordId}"]`);
        try {
          button.disabled = true;
          const { error } = await db.from("attendance")
            .update({ status: select.value })
            .eq("id", recordId);
          if (error) throw error;
          await loadAdminDashboard();
          toast("Status absensi berhasil diperbarui oleh admin.");
        } catch (error) {
          toast(error.message || "Gagal memperbarui status.", true);
        } finally {
          button.disabled = false;
        }
      });
    });
  }

  $("participantForm").addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.currentTarget;
    setLoading(form, true);
    try {
      const code = $("newCode").value.replace(/\D/g, "").slice(0, 4);
      if (code.length < 4) {
        throw new Error("Kode akses harus 4 digit angka terakhir NIM.");
      }

      const { error } = await db.rpc("admin_create_participant", {
        p_name: $("newName").value.trim(),
        p_code: code
      });
      if (error) throw error;
      form.reset();
      await loadAdminDashboard();
      toast("Peserta berhasil ditambahkan.");
    } catch (error) {
      toast(error.message || "Gagal menambah peserta.", true);
    } finally {
      setLoading(form, false);
    }
  });

  // ---------------- UPLOAD MASSAL PESERTA DARI CSV (BERTAHAP PER 5 BARIS) ----------------
  $("uploadCsvBtn").addEventListener("click", async () => {
    const fileInput = $("csvFileInput");
    const file = fileInput.files[0];
    if (!file) {
      toast("Pilih file CSV terlebih dahulu.", true);
      return;
    }

    const btn = $("uploadCsvBtn");
    btn.disabled = true;
    btn.textContent = "Membaca file...";

    try {
      const text = await file.text();
      const lines = text.split(/\r?\n/).filter(line => line.trim() !== "");
      const rows = [];

      for (const line of lines) {
        const separator = line.includes(";") ? ";" : ",";
        const parts = line.split(separator)
          .map(s => s.replace(/^"|"$/g, "").trim())
          .filter(s => s !== "");

        if (parts.length >= 2) {
          let name = "";
          let rawNim = "";

          if (/^\d+$/.test(parts[0].replace(/\D/g, "")) && parts[0].replace(/\D/g, "").length >= 4) {
            rawNim = parts[0].replace(/\D/g, "");
            name = parts[1];
          } else {
            name = parts[0];
            rawNim = parts[1].replace(/\D/g, "");
          }

          if (!rawNim || !name || name.toLowerCase() === "nama") continue;

          const last4 = rawNim.slice(-4).padStart(4, "0");
          rows.push({ name, code: last4 });
        }
      }

      if (rows.length === 0) {
        throw new Error("Tidak ada data valid di dalam file CSV.");
      }

      let totalInserted = 0;
      let totalSkipped = 0;
      const chunkSize = 5;

      for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize);
        btn.textContent = `Mengunggah (${Math.min(i + chunkSize, rows.length)}/${rows.length})...`;

        const { data, error } = await db.rpc("admin_bulk_create_participants", {
          p_rows: chunk
        });
        if (error) throw error;

        totalInserted += data.inserted || 0;
        totalSkipped += data.skipped || 0;
      }

      fileInput.value = "";
      await loadAdminDashboard();
      toast(`Selesai: ${totalInserted} mahasiswa ditambahkan, ${totalSkipped} dilewati (duplikat/tidak valid).`);
    } catch (error) {
      toast(error.message || "Gagal mengimpor file CSV.", true);
    } finally {
      btn.disabled = false;
      btn.textContent = "Upload File CSV";
    }
  });

  $("eventForm").addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.currentTarget;
    setLoading(form, true);
    try {
      const start = new Date($("eventStart").value);
      const late = new Date($("eventLate").value);
      const end = new Date($("eventEnd").value);
      if (!(start < end && start <= late && late <= end)) {
        throw new Error("Urutan waktu harus: mulai ≤ batas terlambat ≤ akhir.");
      }

      const { error } = await db.from("events").insert({
        title: $("eventTitle").value.trim(),
        start_at: start.toISOString(),
        late_after: late.toISOString(),
        end_at: end.toISOString(),
        is_open: true
      });
      if (error) throw error;

      form.reset();
      await loadAdminDashboard();
      toast("Jadwal absensi berhasil dibuat.");
    } catch (error) {
      toast(error.message || "Gagal membuat kegiatan.", true);
    } finally {
      setLoading(form, false);
    }
  });

  $("refreshAdmin").addEventListener("click", async () => {
    try {
      await loadAdminDashboard();
      toast("Dashboard diperbarui & status Alpha disinkronkan.");
    } catch (error) {
      toast(error.message || "Gagal memuat dashboard.", true);
    }
  });

  // ---------------- DYNAMIC QR DISPLAY ----------------
  async function startQrDisplay(eventId, title) {
    await stopQrDisplay();
    qrEventId = eventId;
    $("qrTitle").textContent = title;
    $("qrModal").showModal();
    await issueNewQr();

    qrInterval = setInterval(issueNewQr, 30000);
  }

  async function issueNewQr() {
    if (!qrEventId) return;
    try {
      const { data, error } = await db.rpc("admin_issue_qr", { p_event_id: qrEventId });
      if (error) throw error;

      const payload = JSON.stringify({
        app: "1C_ATTENDANCE",
        v: 3,
        event_id: qrEventId,
        token: data.token
      });

      $("qrOutput").innerHTML = "";
      new QRCode($("qrOutput"), {
        text: payload,
        width: 250,
        height: 250,
        correctLevel: QRCode.CorrectLevel.M
      });

      const expiresAt = new Date(data.expires_at).getTime();
      if (qrExpiryTimer) clearInterval(qrExpiryTimer);
      qrExpiryTimer = setInterval(() => {
        const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
        $("qrTimer").textContent = seconds > 0
          ? `QR berlaku ${seconds} detik lagi`
          : "Memperbarui QR...";
        if (seconds <= 0 && qrExpiryTimer) {
          clearInterval(qrExpiryTimer);
          qrExpiryTimer = null;
        }
      }, 250);
    } catch (error) {
      toast(error.message || "Gagal membuat QR. Periksa status jadwal.", true);
      await stopQrDisplay();
    }
  }

  async function stopQrDisplay() {
    if (qrInterval) clearInterval(qrInterval);
    if (qrExpiryTimer) clearInterval(qrExpiryTimer);
    qrInterval = null;
    qrExpiryTimer = null;
    qrEventId = null;
    $("qrOutput").innerHTML = "";
    $("qrTimer").textContent = "";
    if ($("qrModal").open) $("qrModal").close();
  }

  $("closeQr").addEventListener("click", stopQrDisplay);
  $("stopQr").addEventListener("click", stopQrDisplay);

  // ---------------- EXPORT ----------------
  $("exportCsv").addEventListener("click", async () => {
    try {
      await loadAdminDashboard();
    } catch (_) {
      // Tetap ekspor data cache jika gagal refresh
    }

    const formatWib = isoString => {
      if (!isoString) return "";
      const date = new Date(isoString);
      return date.toLocaleString("id-ID", {
        timeZone: "Asia/Jakarta",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      }).replace(/\./g, ":") + " WIB";
    };

    const rows = [
      ["Nama Peserta", "Kegiatan", "Status", "Waktu"],
      ...attendanceCache.map(record => [
        record.participants?.name || "",
        record.events?.title || "",
        record.status,
        formatWib(record.created_at)
      ])
    ];
    const csv = rows.map(row =>
      row.map(value => `"${String(value).replace(/"/g, '""')}"`).join(",")
    ).join("\r\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "rekap-absensi.csv";
    link.click();
    URL.revokeObjectURL(url);
  });

  // Restore admin session after page reload.
  db.auth.getSession().then(async ({ data, error }) => {
    if (error || !data.session) return;
    try {
      const { data: isAdmin, error: roleError } = await db.rpc("is_current_user_admin");
      if (roleError) throw roleError;
      if (isAdmin) {
        $("adminLogin").classList.add("hidden");
        $("adminHome").classList.remove("hidden");
        await loadAdminDashboard();
      }
    } catch (error) {
      toast(error.message || "Tidak dapat memulihkan sesi admin.", true);
    }
  });
})();
