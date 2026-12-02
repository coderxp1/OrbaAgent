(() => {
  const selector = document.querySelector(".pricing-cycle");
  if (!selector) return;
  const prices = {
    basic: { monthly: "$9.99", yearly: "$99.99", savings: "$19.89" },
    pro: { monthly: "$24.99", yearly: "$249.99", savings: "$49.89" },
  };
  const message = document.querySelector("[data-billing-message]");
  const usage = document.querySelector("[data-usage]");
  const portal = document.querySelector("[data-portal]");
  const login = document.querySelector("[data-billing-login]");
  const checkout = Array.from(document.querySelectorAll("[data-checkout]"));
  let interval = "monthly";

  function refreshPrices() {
    interval = selector.querySelector(":checked").value;
    for (const card of document.querySelectorAll("[data-plan]")) {
      const price = prices[card.dataset.plan];
      card.querySelector("[data-amount]").textContent = price[interval];
      card.querySelector("[data-period]").textContent = interval === "monthly" ? " / month" : " / year";
      card.querySelector("[data-price-detail]").textContent = interval === "monthly"
        ? price.yearly + " billed yearly. Save " + price.savings + "."
        : "Billed once a year. Save " + price.savings + " vs monthly billing.";
    }
  }

  function showUsage(label, value) {
    const item = document.createElement("div");
    const title = document.createElement("dt");
    const body = document.createElement("dd");
    title.textContent = label;
    body.textContent = value;
    item.append(title, body);
    usage.append(item);
  }

  async function loadAccount() {
    const response = await fetch("/api/billing/status", { cache: "no-store" });
    if (response.status === 401) return;
    if (!response.ok) throw new Error("Subscription and usage are temporarily unavailable.");
    const account = await response.json();
    login.hidden = true;
    portal.hidden = !account.canManage;
    for (const button of checkout) button.hidden = account.state === "paid";
    for (const link of document.querySelectorAll("[data-trial]")) {
      link.href = "#billing";
      link.textContent = "View your subscription";
    }

    const date = account.expiresAt ? new Date(account.expiresAt).toLocaleDateString() : "";
    const plan = account.plan === "pro" ? "Orba Pro" : "Orba Basic";
    if (account.state === "paid") message.textContent = plan + " access through " + date + ".";
    else if (account.state === "trial") message.textContent = "Your free trial ends " + date + ".";
    else message.textContent = "Your access has ended. Choose a subscription to resume.";
    if (account.usage) {
      showUsage("AI runs", account.usage.runs + " / " + account.usage.runLimit);
      showUsage("Images", account.usage.images + " / " + account.usage.imageLimit);
      const reset = new Date(account.usage.resetsAt);
      showUsage(
        account.state === "trial" ? "Trial allowance ends" : "Monthly reset (UTC)",
        account.state === "trial" ? reset.toLocaleDateString() : reset.toLocaleDateString(undefined, { timeZone: "UTC" })
      );
    }
    showUsage("Extra usage credits", "Unavailable in this preview");
    usage.hidden = false;
  }

  async function navigateToStripe(endpoint, origin, button, payload) {
    for (const item of [portal, ...checkout]) item.disabled = true;
    button.setAttribute("aria-busy", "true");
    message.textContent = "Opening Stripe…";
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Stripe is temporarily unavailable.");
      const destination = new URL(result.url);
      if (destination.origin !== origin || destination.username || destination.password) throw new Error("Could not verify the Stripe destination.");
      window.location.assign(destination.href);
    } catch (error) {
      message.textContent = error.message;
    } finally {
      button.removeAttribute("aria-busy");
      for (const item of [portal, ...checkout]) item.disabled = false;
    }
  }

  selector.hidden = false;
  selector.addEventListener("change", refreshPrices);
  refreshPrices();
  for (const button of checkout) {
    button.addEventListener("click", () => navigateToStripe("/api/billing/checkout", "https://checkout.stripe.com", button, { plan: button.dataset.checkout, interval }));
  }
  portal.addEventListener("click", () => navigateToStripe("/api/billing/portal", "https://billing.stripe.com", portal, {}));
  loadAccount().catch(error => { message.textContent = error.message; });
})();
