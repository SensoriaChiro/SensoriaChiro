/*! Sensoria static contact form — posts to /api/contact, then /thank-you/. */
(function () {
  "use strict";
  function onReady(fn) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn);
    else fn();
  }
  onReady(function () {
    var form = document.getElementById("sensoria_contact_form");
    if (!form) return;
    var started = document.getElementById("sensoria_form_started");
    if (started && !started.value) started.value = String(Date.now());
    var errBox = document.getElementById("sensoria-form-error");
    var btn = form.querySelector('button[type="submit"], input[type="submit"]');

    function showError(msg) {
      if (!errBox) return;
      errBox.textContent = msg;
      errBox.hidden = false;
    }

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = "";
      }
      if (started && !started.value) started.value = String(Date.now());
      if (btn) btn.disabled = true;
      var data = {
        name: (form.querySelector('[name="name"]') || {}).value || "",
        phone: (form.querySelector('[name="phone"]') || {}).value || "",
        email: (form.querySelector('[name="email"]') || {}).value || "",
        message: (form.querySelector('[name="message"]') || {}).value || "",
        company_website: (form.querySelector('[name="company_website"]') || {}).value || "",
        form_started: (started && started.value) || String(Date.now()),
      };
      fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(data),
      })
        .then(function (res) {
          return res.json().then(function (body) {
            return { res: res, body: body };
          });
        })
        .then(function (out) {
          if (out.body && out.body.ok) {
            window.location.href = out.body.redirect || "/thank-you/";
            return;
          }
          showError((out.body && out.body.error) || "Your message could not be sent. Please try again.");
          if (btn) btn.disabled = false;
        })
        .catch(function () {
          showError("Your message could not be sent. Please try again, or email info@sensoriachiro.com.");
          if (btn) btn.disabled = false;
        });
    });
  });
})();
