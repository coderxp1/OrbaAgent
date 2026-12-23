(() => {
  const cycle = document.querySelector(".pricing-cycle");
  const currencyPicker = document.querySelector("[data-pricing-currency]");
  if (!cycle || !currencyPicker) return;

  const euroRegions = new Set("AD AT BE BG CY DE EE ES FI FR GR HR IE IT LT LU LV MC ME MT NL PT SI SK SM VA XK".split(" "));
  const plans = {
    basic: { monthly: 999, yearly: 9999 },
    pro: { monthly: 2499, yearly: 24999 },
  };
  const preferenceKey = "orba-pricing-currency";
  let currency = (navigator.languages || [navigator.language]).some((language) => {
    try { return euroRegions.has(new Intl.Locale(language).region); }
    catch { return false; }
  }) ? "EUR" : "USD";
  try {
    const saved = localStorage.getItem(preferenceKey);
    if (saved === "EUR" || saved === "USD") currency = saved;
  } catch {
    // Pricing remains usable when browser storage is unavailable.
  }
  currencyPicker.querySelector(`[value="${currency}"]`).checked = true;

  function refreshPrices() {
    const interval = cycle.querySelector(":checked").value;
    const currency = currencyPicker.querySelector(":checked").value;
    const formatter = new Intl.NumberFormat("en-US", { style: "currency", currency });
    const money = (cents) => formatter.format(cents / 100);
    for (const card of document.querySelectorAll("[data-plan]")) {
      const plan = plans[card.dataset.plan];
      if (!plan) continue;
      const savings = money(plan.monthly * 12 - plan.yearly);
      card.querySelector("[data-amount]").textContent = money(plan[interval]);
      card.querySelector("[data-period]").textContent = interval === "monthly" ? " / month" : " / year";
      card.querySelector("[data-price-detail]").textContent = interval === "monthly"
        ? money(plan.yearly) + " billed yearly. Save " + savings + "."
        : "Billed once a year. Save " + savings + " vs monthly billing.";
    }
  }

  cycle.hidden = false;
  currencyPicker.hidden = false;
  cycle.addEventListener("change", refreshPrices);
  currencyPicker.addEventListener("change", () => {
    try { localStorage.setItem(preferenceKey, currencyPicker.querySelector(":checked").value); }
    catch { /* The selection still applies to this page. */ }
    refreshPrices();
  });
  refreshPrices();
})();
