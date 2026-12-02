(() => {
  const selector = document.querySelector(".pricing-cycle");
  if (!selector) return;
  const prices = {
    basic: { monthly: "$9.99", yearly: "$99.99", savings: "$19.89" },
    pro: { monthly: "$24.99", yearly: "$249.99", savings: "$49.89" },
  };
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

  selector.hidden = false;
  selector.addEventListener("change", refreshPrices);
  refreshPrices();
})();
