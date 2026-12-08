/* Shared online mode for RideHive. All sensitive payment work stays in Supabase Edge Functions. */
(function () {
  "use strict";
  const config = window.RIDEHIVE_CONFIG || {};
  const cloudEnabled = !!(config.supabaseUrl && config.supabaseAnonKey && window.supabase?.createClient);
  let client = null;
  let activeSession = null;
  let refreshTimer = null;
  let refreshing = false;

  function setMode(text) {
    document.querySelectorAll(".demo-note").forEach((el) => { el.textContent = text; });
  }
  function tellError(error, fallback) {
    const message = error?.message || fallback || "Please try again.";
    showToast(message.slice(0, 180));
  }
  async function edgeFunctionErrorMessage(error, fallback) {
    const response = error?.context;
    if (response && typeof response.json === "function") {
      try {
        const payload = await (typeof response.clone === "function" ? response.clone() : response).json();
        if (typeof payload?.error === "string" && payload.error) return payload.error;
        if (typeof payload?.message === "string" && payload.message) return payload.message;
      } catch (_) {}
    }
    return error?.message || fallback || "Please try again.";
  }
  function mapBike(row, images, pickupArea = "") {
    const photos = images || [];
    return {
      id: row.id, ownerId: row.owner_id, ownerName: row.owner_name, brand: row.brand,
      category: row.category, city: row.city, price: Number(row.daily_price),
      cc: row.engine, transmission: row.transmission, description: row.description,
      status: row.status, image: photos[0]?.url || "", imagePath: photos[0]?.path || "",
      imagePaths: photos.map((photo) => photo.path), images: photos, pickupArea,
      rating: "New", reviews: 0, color: "#dfe9da", emoji: "🏍️",
    };
  }
  function mapBooking(row, payment) {
    return {
      id: row.id, bikeId: row.bike_id, customerId: row.customer_id,
      customerName: row.customer_name, ownerId: row.owner_id, ownerName: row.owner_name,
      bikeBrand: row.bike_brand, from: row.start_date, to: row.end_date,
      days: Number(row.days), totalPaise: Number(row.total_paise), total: Number(row.total_paise) / 100,
      status: row.status, createdAt: row.created_at,
      paymentStatus: payment?.status || "", transferStatus: payment?.transfer_status || "",
      rentalPaymentStatus: row.rental_payment_status || "unpaid",
      rentalPaymentMethod: row.rental_payment_method || "cash_on_pickup",
      rentalPaidAt: row.rental_paid_at || null,
    };
  }
  function applyCloudSettings(row) {
    if (!row) return;
    settings = {
      brand: row.brand, heroTitle: row.hero_title, heroText: row.hero_text,
      featuredTitle: row.featured_title, featuredText: row.featured_text, notice: row.notice || "",
    };
    applySettings();
  }
  async function refreshCloud(options = {}) {
    if (!client || refreshing) return;
    refreshing = true;
    try {
      const { data: { session } } = await client.auth.getSession();
      activeSession = session;
      const authUser = session?.user || null;
      if (authUser) {
        const { data: profile, error } = await client.from("profiles").select("id,full_name,phone,role").eq("id", authUser.id).maybeSingle();
        if (error) throw error;
        currentUser = profile ? { id: profile.id, name: profile.full_name || authUser.email, email: authUser.email, phone: profile.phone, role: profile.role } : null;
      } else currentUser = null;

      const [bikeResult, settingResult] = await Promise.all([
        client.from("bikes").select("*").order("created_at", { ascending: false }),
        client.from("site_settings").select("*").eq("id", true).maybeSingle(),
      ]);
      if (bikeResult.error) throw bikeResult.error;
      if (settingResult.error) throw settingResult.error;
      let pickupAreas = new Map();
      if (currentUser?.role === "owner") {
        const pickupResult = await client.from("bike_pickup_details").select("bike_id,pickup_area");
        if (pickupResult.error) throw pickupResult.error;
        pickupAreas = new Map((pickupResult.data || []).map((row) => [row.bike_id, row.pickup_area]));
      }
      bikes = await Promise.all((bikeResult.data || []).map(async (row) => {
        const paths = [row.image_path, ...(Array.isArray(row.image_paths) ? row.image_paths : [])].filter(Boolean);
        const images = await Promise.all(paths.map(async (path) => {
          const { data } = await client.storage.from("bike-photos").createSignedUrl(path, 3600);
          return { path, url: data?.signedUrl || "" };
        }));
        return mapBike(row, images.filter((photo) => photo.url), pickupAreas.get(row.id) || "");
      }));
      applyCloudSettings(settingResult.data);

      if (currentUser) {
        const { data: bookingRows, error: bookingError } = await client.from("bookings").select("*").order("created_at", { ascending: false });
        if (bookingError) throw bookingError;
        const ids = (bookingRows || []).map((b) => b.id);
        let payMap = new Map();
        if (ids.length) {
          const { data: paymentRows, error: paymentError } = await client.from("payments")
            .select("booking_id,status,transfer_status").in("booking_id", ids);
          if (paymentError) throw paymentError;
          payMap = new Map((paymentRows || []).map((p) => [p.booking_id, p]));
        }
        bookings = (bookingRows || []).map((row) => mapBooking(row, payMap.get(row.id)));
        if (currentUser.role === "admin") {
          const [userResult, payoutResult] = await Promise.all([
            client.from("profiles").select("id,full_name,phone,role,created_at").order("created_at", { ascending: false }),
            client.from("owner_payout_accounts").select("owner_id,linked_account_id,status"),
          ]);
          if (userResult.error) throw userResult.error;
          if (payoutResult.error) throw payoutResult.error;
          const payouts = new Map((payoutResult.data || []).map((p) => [p.owner_id, p]));
          users = (userResult.data || []).map((u) => ({
            id: u.id, name: u.full_name, phone: u.phone, role: u.role, email: "Protected account",
            joined: u.created_at, payout: payouts.get(u.id) || null,
          }));
        } else users = [];
      } else {
        bookings = [];
        users = [];
      }
      updateNav();
      const editing = document.querySelector("#dashContent input:focus, #dashContent textarea:focus, #dashContent select:focus");
      if (options.renderDashboard && currentUser && !editing && !document.getElementById("dashboardView").hidden) openDashboard();
      if (options.initial) renderBikes(getVisibleBikes());
    } catch (error) {
      console.error("RideHive cloud refresh failed", error);
      if (options.initial) {
        bikes = []; bookings = []; users = [];
        setMode("Online service connection failed · Check the project settings and database setup.");
        renderBikes([]);
        showToast("The online service is not ready yet. Check the setup steps in SETUP.md.");
      } else tellError(error, "Could not sync the latest site data.");
    } finally {
      refreshing = false;
    }
  }
  function startPolling() {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (!document.hidden) refreshCloud({ renderDashboard: true });
    }, 20000);
  }
  async function signedInFromResult(data) {
    if (!data?.session) {
      closeAuth();
      showToast("Check your email to confirm your account, then log in here.");
      return false;
    }
    await refreshCloud();
    closeAuth(); updateNav(); openDashboard();
    if (pendingBikeId) {
      const id = pendingBikeId; pendingBikeId = null;
      if (currentUser?.role === "customer") openBooking(id);
      else showToast("A customer account is needed to book a bike.");
    }
    return true;
  }

  window.handleLogin = async function (event) {
    event.preventDefault();
    if (!client) return;
    const email = document.getElementById("loginEmail").value.trim().toLowerCase();
    const password = document.getElementById("loginPassword").value;
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) { tellError(error, "Could not sign in."); return; }
    await signedInFromResult(data);
    showToast("Welcome back.");
  };
  window.handleRegister = async function (event) {
    event.preventDefault();
    if (!client) return;
    const name = document.getElementById("registerName").value.trim();
    const email = document.getElementById("registerEmail").value.trim().toLowerCase();
    const phone = document.getElementById("registerPhone").value.trim();
    const password = document.getElementById("registerPassword").value;
    const { data, error } = await client.auth.signUp({
      email, password,
      options: { data: { full_name: name, phone, role: registerRole } },
    });
    if (error) { tellError(error, "Could not create your account."); return; }
    await signedInFromResult(data);
    if (data.session) showToast("Your account is ready, " + name.split(" ")[0] + ".");
  };
  window.logout = async function () {
    if (!client) return;
    const { error } = await client.auth.signOut();
    if (error) { tellError(error, "Could not log out."); return; }
    currentUser = null; bookings = []; users = []; updateNav(); showPublic(); showToast("You have logged out.");
  };

  window.ownerForm = function () {
    return '<section class="dash-panel"><h2>List your bike</h2><p class="panel-sub">Add accurate details and up to 8 clear photos. New listings go to admin review.</p><form id="ownerBikeForm"><div class="form-grid"><div class="field"><label for="bikeBrand">Bike make and model</label><input id="bikeBrand" required placeholder="e.g. Honda H\'ness CB350"></div><div class="field"><label for="bikeCategory">Bike type</label><select id="bikeCategory"><option>Adventure</option><option>Sport</option><option>Classic</option><option>Cruiser</option><option>Commuter</option><option>Scooter</option></select></div><div class="field"><label for="bikeCity">City (shown publicly)</label><input id="bikeCity" required placeholder="Pune, Maharashtra"></div><div class="field"><label for="bikePickupArea">Pick-up area or meeting point</label><input id="bikePickupArea" required minlength="3" maxlength="240" placeholder="e.g. Koregaon Park, Pune"><small>Visible to the booked rider after the booking is confirmed.</small></div><div class="field"><label for="bikePrice">Price per day (₹)</label><input id="bikePrice" type="number" min="100" step="1" required placeholder="1200"></div><div class="field"><label for="bikeCC">Engine size</label><input id="bikeCC" placeholder="350 cc"></div><div class="field"><label for="bikeTransmission">Transmission</label><select id="bikeTransmission"><option>Manual</option><option>Automatic</option></select></div><div class="field full"><label for="bikeDescription">About this bike</label><textarea id="bikeDescription" placeholder="What makes this bike a great ride?"></textarea></div><div class="field full"><label for="bikePhoto">Bike photo (optional)</label><input id="bikePhoto" type="file" accept="image/jpeg,image/png,image/webp" multiple><small>Select up to 8 photos, JPEG, PNG, or WebP; up to 8 MB each. The first photo is shown on the bike card.</small><div class="image-preview-grid" id="bikePhotoPreview"></div></div></div><div class="form-actions"><button class="btn btn-green btn-small" type="submit">Submit for review</button><button class="btn btn-outline btn-small" type="button" onclick="activeDashTab=\'garage\';renderMemberDashboard()">Cancel</button></div></form></section>';
  };
  window.bindOwnerForm = function () {
    const form = document.getElementById("ownerBikeForm");
    if (!form) return;
    const input = document.getElementById("bikePhoto");
    const previewUrls = [];
    input.addEventListener("change", () => {
      previewUrls.forEach((url) => URL.revokeObjectURL(url));
      previewUrls.length = 0;
      const files = Array.from(input.files || []);
      if (files.length > 8) { input.value = ""; showToast("Choose up to 8 photos for one bike."); return; }
      const invalid = files.find((file) => file.size > 8 * 1024 * 1024 || !["image/jpeg", "image/png", "image/webp"].includes(file.type));
      if (invalid) { input.value = ""; showToast("Choose JPEG, PNG, or WebP photos up to 8 MB each."); return; }
      const preview = document.getElementById("bikePhotoPreview");
      preview.innerHTML = files.map((file, index) => {
        const url = URL.createObjectURL(file); previewUrls.push(url);
        return '<div class="photo-preview-card"><img src="' + url + '" alt="Selected bike photo ' + (index + 1) + '">' + (index === 0 ? '<small>Cover photo</small>' : "") + '</div>';
      }).join("");
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = form.querySelector('[type="submit"]'); button.disabled = true;
      const uploadedPaths = [];
      let bikeCreated = false;
      try {
        const files = Array.from(input.files || []);
        if (files.length > 8) throw new Error("Choose up to 8 photos for one bike.");
        for (const file of files) {
          const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
          const imagePath = currentUser.id + "/" + crypto.randomUUID() + "." + ext;
          const { error } = await client.storage.from("bike-photos").upload(imagePath, file, { contentType: file.type, upsert: false });
          if (error) throw error;
          uploadedPaths.push(imagePath);
        }
        const { data: createdBike, error } = await client.from("bikes").insert({
          owner_id: currentUser.id, owner_name: currentUser.name,
          brand: document.getElementById("bikeBrand").value.trim(),
          category: document.getElementById("bikeCategory").value,
          city: document.getElementById("bikeCity").value.trim(),
          daily_price: Number(document.getElementById("bikePrice").value),
          engine: document.getElementById("bikeCC").value.trim() || "Bike",
          transmission: document.getElementById("bikeTransmission").value,
          description: document.getElementById("bikeDescription").value.trim(),
          image_path: uploadedPaths[0] || null, image_paths: uploadedPaths.slice(1), status: "pending",
        }).select("id").single();
        if (error) throw error;
        bikeCreated = true;
        const { error: pickupError } = await client.from("bike_pickup_details").upsert({
          bike_id: createdBike.id,
          pickup_area: document.getElementById("bikePickupArea").value.trim(),
        });
        await refreshCloud(); activeDashTab = "garage"; openDashboard();
        showToast(pickupError ? "Bike saved. Add its private pick-up point in My bikes before accepting a booking." : "Bike submitted. It appears publicly after admin approval.");
      } catch (error) {
        if (uploadedPaths.length && !bikeCreated) {
          const { error: cleanupError } = await client.storage.from("bike-photos").remove(uploadedPaths);
          if (cleanupError) console.warn("Unattached bike photos could not be removed", cleanupError);
        }
        tellError(error, "Could not save the bike listing.");
      }
      finally { button.disabled = false; }
    });
  };
  window.saveBikePickupArea = async function (event, bikeId) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = form.querySelector('[name="pickup_area"]');
    const button = form.querySelector('[type="submit"]');
    const pickupArea = input?.value.trim() || "";
    if (pickupArea.length < 3 || pickupArea.length > 240) { showToast("Enter a pick-up point between 3 and 240 characters."); return; }
    button.disabled = true;
    const { error } = await client.from("bike_pickup_details").upsert({ bike_id: bikeId, pickup_area: pickupArea });
    button.disabled = false;
    if (error) { tellError(error, "Could not save the private pick-up point."); return; }
    await refreshCloud({ renderDashboard: true });
    showToast("Pick-up point saved. It is shared after a booking is confirmed.");
  };
  window.deleteOwnerBike = async function (id) {
    if (bookings.some((b) => b.bikeId === id && ["requested", "confirmed", "paid"].includes(b.status))) {
      showToast("Resolve active booking requests before removing this bike."); return;
    }
    const { error } = await client.from("bikes").delete().eq("id", id);
    if (error) { tellError(error, "Could not remove this bike."); return; }
    await refreshCloud(); openDashboard(); showToast("Bike removed from your garage.");
  };
  window.setBookingStatus = async function (id, status, refreshMember) {
    if (!currentUser || !["confirmed", "declined"].includes(status)) return;
    const { error } = await client.from("bookings").update({ status }).eq("id", id).eq("status", "requested");
    if (error) { tellError(error, "Could not update the booking request."); return; }
    await refreshCloud();
    if (refreshMember) openDashboard(); else renderAdmin();
    showToast("Booking marked " + status + ".");
  };
  window.setRentalPaymentStatus = async function (bookingId, status) {
    if (!currentUser || currentUser.role !== "owner" || !["paid", "unpaid"].includes(status)) return;
    const { data, error } = await client.functions.invoke("set-rental-payment-status", {
      body: { booking_id: bookingId, status },
    });
    if (error || data?.error) { tellError(error || data, "Could not update the cash-on-pickup payment status."); return; }
    await refreshCloud({ renderDashboard: true });
    showToast(status === "paid" ? "Rental marked paid. Cash received at pickup." : "Rental marked unpaid.");
  };
  window.adminSetBike = async function (id, status) {
    const { error } = await client.from("bikes").update({ status }).eq("id", id);
    if (error) { tellError(error, "Could not update this listing."); return; }
    await refreshCloud(); renderAdmin(); renderBikes(getVisibleBikes()); showToast("Listing updated.");
  };
  window.adminDeleteBike = async function (id) {
    const { error } = await client.from("bikes").delete().eq("id", id);
    if (error) { tellError(error, "Could not delete this listing. Resolve bookings first."); return; }
    await refreshCloud(); renderAdmin(); renderBikes(getVisibleBikes()); showToast("Bike listing deleted.");
  };

  window.adminUsers = function () {
    const people = users.filter((u) => u.role === "owner");
    if (!users.length) return '<section class="dash-panel"><h2>Accounts and owner payouts</h2><p class="panel-sub">No accounts are registered yet.</p></section>';
    return '<section class="dash-panel"><h2>Accounts and owner payouts</h2><p class="panel-sub">Razorpay Route must approve and onboard an owner first. Paste the linked account ID from its dashboard, then set the status to active after verifying onboarding.</p><div class="table-wrap"><table class="data-table"><thead><tr><th>Name</th><th>Contact</th><th>Role</th><th>Linked account ID</th><th>Setup</th><th></th></tr></thead><tbody>' + users.map((u) => {
      const payout = u.payout || {};
      return '<tr><td class="table-title">' + esc(u.name) + '</td><td>' + esc(u.phone || "—") + '</td><td><span class="status">' + esc(u.role) + '</span></td><td>' + (u.role === "owner" ? '<input id="linked-' + esc(u.id) + '" value="' + esc(payout.linked_account_id || "") + '" placeholder="acc_..." aria-label="Razorpay linked account ID">' : '—') + '</td><td>' + (u.role === "owner" ? '<select id="payout-' + esc(u.id) + '"><option value="pending" ' + (payout.status !== "active" ? "selected" : "") + '>Pending</option><option value="active" ' + (payout.status === "active" ? "selected" : "") + '>Active</option><option value="paused" ' + (payout.status === "paused" ? "selected" : "") + '>Paused</option></select>' : '—') + '</td><td>' + (u.role === "owner" ? '<button class="mini-btn" onclick="saveOwnerPayout(\'' + esc(u.id) + '\')">Save</button>' : '—') + '</td></tr>';
    }).join("") + '</tbody></table></div><p class="panel-sub">Account email addresses are protected and are not shown in this admin list.</p></section>';
  };
  window.saveOwnerPayout = async function (ownerId) {
    const accountId = document.getElementById("linked-" + ownerId).value.trim();
    const status = document.getElementById("payout-" + ownerId).value;
    if (!/^acc_[A-Za-z0-9]+$/.test(accountId)) { showToast("Enter the linked account ID from the payment provider."); return; }
    const { error } = await client.from("owner_payout_accounts").upsert({ owner_id: ownerId, linked_account_id: accountId, status, updated_at: new Date().toISOString() });
    if (error) { tellError(error, "Could not save the payout account."); return; }
    await refreshCloud(); renderAdmin(); showToast("Owner payout setup saved.");
  };
  window.bindAdminEditor = function () {
    const form = document.getElementById("siteEditorForm"); if (!form) return;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const row = {
        id: true,
        brand: document.getElementById("editBrand").value.trim() || defaultSettings.brand,
        hero_title: document.getElementById("editHeroTitle").value.trim() || defaultSettings.heroTitle,
        hero_text: document.getElementById("editHeroText").value.trim() || defaultSettings.heroText,
        featured_title: document.getElementById("editFeaturedTitle").value.trim() || defaultSettings.featuredTitle,
        featured_text: document.getElementById("editFeaturedText").value.trim() || defaultSettings.featuredText,
        notice: document.getElementById("editNotice").value.trim(),
      };
      const { error } = await client.from("site_settings").update(row).eq("id", true);
      if (error) { tellError(error, "Could not update the website content."); return; }
      applyCloudSettings(row); showToast("Website changes are live for everyone.");
    });
  };
  window.resetWebsiteText = async function () {
    const row = {
      id: true, brand: defaultSettings.brand, hero_title: defaultSettings.heroTitle,
      hero_text: defaultSettings.heroText, featured_title: defaultSettings.featuredTitle,
      featured_text: defaultSettings.featuredText, notice: defaultSettings.notice,
    };
    const { error } = await client.from("site_settings").update(row).eq("id", true);
    if (error) { tellError(error, "Could not reset the website text."); return; }
    applyCloudSettings(row); renderAdmin(); showToast("Website text reset.");
  };

  window.bookingList = function (items) {
    if (!items.length) return '<div class="inline-empty">No bookings yet. <button class="text-action" onclick="showPublic();document.getElementById(\'explore\').scrollIntoView({behavior:\'smooth\'})">Explore bikes</button></div>';
    return '<div class="booking-list">' + items.slice().reverse().map((b) => {
      const contacts = b.status === "confirmed" ? bookingContactControl(b, "Show pickup & owner contact") : "";
      const rentalStatus = b.status === "confirmed"
        ? '<small class="rental-payment-status">Rental: ' + (b.rentalPaymentStatus === "paid" ? 'Paid · cash received' : 'Unpaid · cash on pickup') + '</small>'
        : '';
      return '<div class="booking-card"><div><strong>' + esc(b.bikeBrand || "Bike booking") + '</strong><small>' + esc(b.from) + ' → ' + esc(b.to) + ' · ' + Number(b.days) + ' day(s)</small><small>Owner: ' + esc(b.ownerName || "Bike owner") + '</small>' + rentalStatus + contacts + '</div><div class="booking-right"><span class="status ' + esc(b.status) + '">' + esc(b.status) + '</span><b>' + currency(b.total) + '</b></div></div>';
    }).join("") + '</div>';
  };
  window.ownerRequests = function (items) {
    const incoming = bookings.filter((b) => items.some((x) => x.id === b.bikeId)).slice().reverse();
    if (!incoming.length) return '<section class="dash-panel"><h2>Booking requests</h2><p class="panel-sub">New requests will appear here.</p><div class="inline-empty">No booking requests yet.</div></section>';
    return '<section class="dash-panel"><h2>Booking requests</h2><p class="panel-sub">Accept or decline requests for your bikes. Rental is paid directly to you in cash at pickup.</p><div class="table-wrap"><table class="data-table"><thead><tr><th>Bike and rider</th><th>Dates</th><th>Rental total</th><th>Booking status</th><th>Rental payment</th><th>Action</th></tr></thead><tbody>' + incoming.map((b) => {
      const rentalStatus = b.rentalPaymentStatus === "paid" ? "Paid · cash received" : "Unpaid · cash on pickup";
      const paymentControl = b.status === "confirmed"
        ? '<span class="rental-payment-status">' + rentalStatus + '</span><button class="mini-btn" onclick="setRentalPaymentStatus(\'' + esc(b.id) + '\',\'' + (b.rentalPaymentStatus === "paid" ? "unpaid" : "paid") + '\')">Mark ' + (b.rentalPaymentStatus === "paid" ? "unpaid" : "paid") + '</button>'
        : '—';
      const actions = b.status === "requested"
        ? '<button class="mini-btn" onclick="setBookingStatus(\'' + esc(b.id) + '\',\'confirmed\',true)">Accept</button><button class="mini-btn danger" onclick="setBookingStatus(\'' + esc(b.id) + '\',\'declined\',true)">Decline</button>'
        : b.status === "confirmed" ? bookingContactControl(b, "Pickup & rider contact") : '—';
      return '<tr><td><span class="table-title">' + esc(b.bikeBrand || "Bike") + '</span><br>' + esc(b.customerName) + '</td><td>' + esc(b.from) + ' to ' + esc(b.to) + '</td><td>' + currency(b.total) + '</td><td><span class="status ' + esc(b.status) + '">' + esc(b.status) + '</span></td><td>' + paymentControl + '</td><td><div class="row-actions">' + actions + '</div></td></tr>';
    }).join("") + '</tbody></table></div><p class="panel-sub">Mark Paid only after you have received the rental cash from the rider.</p></section>';
  };

  function bookingContactControl(booking, label) {
    const panelId = "booking-contact-" + String(booking.id).replace(/[^a-zA-Z0-9_-]/g, "");
    return '<div class="booking-contact-action"><button class="mini-btn" type="button" onclick="showBookingContacts(\'' + esc(booking.id) + '\',\'' + panelId + '\',this)">' + esc(label) + '</button><div class="booking-contact-details" id="' + panelId + '" hidden></div></div>';
  }
  window.showBookingContacts = async function (bookingId, panelId, button) {
    const panel = document.getElementById(panelId);
    if (!panel) return;
    if (!panel.hidden) { panel.hidden = true; return; }
    panel.hidden = false;
    if (panel.dataset.loaded === "true") return;
    button.disabled = true;
    const originalLabel = button.textContent;
    button.textContent = "Loading…";
    try {
      const { data, error } = await client.functions.invoke("booking-contacts", { body: { booking_id: bookingId } });
      if (error || data?.error) {
        panel.textContent = error?.message || data?.error || "Could not load the booking contact details.";
        return;
      }
      const phone = String(data.contact_phone || "");
      const digits = phone.replace(/\D/g, "");
      const tel = (phone.trim().startsWith("+") ? "+" : "") + digits;
      panel.innerHTML = '<strong>' + esc(data.contact_role || "Contact") + ': ' + esc(data.contact_name || "") + '</strong><a href="tel:' + esc(tel) + '">' + esc(phone) + ' · Call</a><span>Bike pick-up area: ' + esc(data.pickup_location || data.pickup_area || "") + '</span>';
      panel.dataset.loaded = "true";
    } catch (error) {
      panel.textContent = error?.message || "Could not load the booking contact details. Please try again.";
    } finally {
      button.disabled = false;
      button.textContent = originalLabel;
    }
  };

  window.submitBooking = async function (event) {
    event.preventDefault();
    const from = document.getElementById("bookingFrom").value;
    const to = document.getElementById("bookingTo").value;
    if (!from || !to || to <= from) { showToast("Choose a return date after the pick-up date."); return; }
    const { data, error } = await client.functions.invoke("request-booking", { body: { bike_id: bookingBikeId, start_date: from, end_date: to } });
    if (error || data?.error) {
      const message = data?.error || await edgeFunctionErrorMessage(error, "Could not send the booking request.");
      showToast(String(message).slice(0, 180));
      return;
    }
    closeBooking(); await refreshCloud(); activeDashTab = "trips"; openDashboard();
    showToast("Request sent. The bike owner can now review it.");
  };
  function loadRazorpay() {
    return new Promise((resolve, reject) => {
      if (window.Razorpay) return resolve();
      const script = document.createElement("script");
      script.src = "https://checkout.razorpay.com/v1/checkout.js";
      script.onload = resolve; script.onerror = () => reject(new Error("Could not load the secure payment window."));
      document.head.appendChild(script);
    });
  }
  window.startPayment = async function (bookingId) {
    if (!config.razorpayKeyId) { showToast("Online payments are not configured yet."); return; }
    try {
      const { data, error } = await client.functions.invoke("create-payment-order", { body: { booking_id: bookingId } });
      if (error || data?.error) throw error || new Error(data.error);
      await loadRazorpay();
      const checkout = new window.Razorpay({
        key: config.razorpayKeyId, amount: data.amount, currency: data.currency,
        order_id: data.order_id, name: settings.brand,
        description: "Confirmed bike rental",
        prefill: { name: currentUser?.name || "", email: currentUser?.email || "" },
        theme: { color: "#496c4c" },
        handler: async (response) => {
          const result = await client.functions.invoke("verify-payment", { body: response });
          if (result.error || result.data?.error) {
            tellError(result.error || result.data, "Payment needs a status check. Please contact support before paying again.");
          } else {
            await refreshCloud({ renderDashboard: true });
            showToast(result.data?.payout_status === "processed" ? "Payment received and owner payout completed." : "Payment received. Owner payout status: " + (result.data?.payout_status || "processing") + ".");
          }
        },
        modal: { ondismiss: () => refreshCloud({ renderDashboard: true }) },
      });
      checkout.on("payment.failed", (response) => tellError(new Error(response?.error?.description || "Payment did not complete.")));
      checkout.open();
    } catch (error) { tellError(error, "Could not start online payment."); }
  };

  if (!cloudEnabled) {
    setMode("Preview only · Add your Supabase settings in ridehive-config.js, then deploy to make data shared across devices.");
    document.querySelectorAll(".auth-admin-note").forEach((el) => { el.innerHTML = "<strong>Preview mode</strong><br>This browser-only preview is not a live customer service. Follow SETUP.md to enable secure accounts and shared online data."; });
    return;
  }

  client = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  window.rideHiveClient = client;
  window.rideHiveCloudMode = true;
  window.saveOwnerBike = async function (event) {
    event.preventDefault();
    if (!currentUser || currentUser.role !== "owner") { showToast("Log in to the owner account to edit this bike."); return; }
    const bikeId = document.getElementById("ownerBikeEditId").value;
    const bike = bikes.find((item) => item.id === bikeId && item.ownerId === currentUser.id);
    const brand = document.getElementById("ownerBikeEditBrand").value.trim();
    if (!bike) { showToast("That bike is not in your account."); return; }
    if (!brand) { showToast("Enter a bike name before saving."); return; }
    if (ownerEditCurrentPhotos.length + ownerEditAddedPhotos.length > 8) { showToast("A bike can have up to 8 photos."); return; }
    const invalid = ownerEditAddedPhotos.find((photo) => photo.file.size > 8 * 1024 * 1024 || !["image/jpeg", "image/png", "image/webp"].includes(photo.file.type));
    if (invalid) { showToast("Choose JPEG, PNG, or WebP photos up to 8 MB each."); return; }

    const form = event.currentTarget;
    const button = form.querySelector('[type="submit"]');
    const previousImagePaths = bike.imagePaths || [];
    const uploadedImagePaths = [];
    let bikeUpdated = false;
    button.disabled = true;
    try {
      const changes = { brand };
      const newPhotos = [];
      for (const photo of ownerEditAddedPhotos) {
        const file = photo.file;
        const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
        const imagePath = currentUser.id + "/" + crypto.randomUUID() + "." + ext;
        const { error: uploadError } = await client.storage.from("bike-photos").upload(imagePath, file, {
          contentType: file.type, upsert: false,
        });
        if (uploadError) throw uploadError;
        uploadedImagePaths.push(imagePath);
        newPhotos.push({ path: imagePath });
      }
      const nextPhotos = ownerEditCurrentPhotos.concat(newPhotos);
      const nextPaths = nextPhotos.map((photo) => photo.path).filter(Boolean);
      changes.image_path = nextPaths[0] || null;
      changes.image_paths = nextPaths.slice(1);

      const { data, error } = await client.from("bikes").update(changes)
        .eq("id", bikeId).eq("owner_id", currentUser.id).select("id").maybeSingle();
      if (error) throw error;
      if (!data) throw new Error("This bike could not be found in your owner account.");
      bikeUpdated = true;

      closeOwnerBikeEditor();
      await refreshCloud({ renderDashboard: true });
      renderBikes(getVisibleBikes());
      const noLongerUsed = previousImagePaths.filter((path) => !nextPaths.includes(path) && path.startsWith(currentUser.id + "/") &&
        !bikes.some((item) => item.id !== bikeId && (item.imagePaths || []).includes(path)));
      if (noLongerUsed.length) {
        const { error: cleanupError } = await client.storage.from("bike-photos").remove(noLongerUsed);
        if (cleanupError) console.warn("Removed bike photos could not be deleted", cleanupError);
      }
      showToast("Bike details updated.");
    } catch (error) {
      if (uploadedImagePaths.length && !bikeUpdated) {
        const { error: cleanupError } = await client.storage.from("bike-photos").remove(uploadedImagePaths);
        if (cleanupError) console.warn("Unused bike photo could not be removed", cleanupError);
      }
      tellError(error, "Could not update this bike.");
    } finally {
      button.disabled = false;
    }
  };
  setMode("Online service · Accounts, bikes, bookings, and website updates sync across devices.");
  document.querySelectorAll(".auth-admin-note").forEach((el) => { el.innerHTML = "<strong>Secure account access</strong><br>Use your email and password. Confirm your email if the site asks you to."; });
  document.querySelectorAll("#bookingForm .field.small").forEach((el) => { el.textContent = "The bike owner reviews your request. Once confirmed, pay the rental amount directly to the owner in cash at pickup."; });
  bikes = []; users = []; bookings = []; currentUser = null;
  renderBikes([]); updateNav();
  refreshCloud({ initial: true }); startPolling();
  client.auth.onAuthStateChange((_event, session) => {
    activeSession = session;
    setTimeout(() => refreshCloud({ renderDashboard: true }), 0);
  });
})();
