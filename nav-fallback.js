/*! Sensoria static nav fallback — works without jQuery / WP admin-ajax. */
(function () {
  "use strict";

  function onReady(fn) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", fn);
    } else {
      fn();
    }
  }

  function isDesktop() {
    return window.matchMedia("(min-width: 1025px)").matches;
  }

  function closeJetMenus(root) {
    (root || document)
      .querySelectorAll(".jet-menu-item.sensoria-open, .jet-menu-item.jet-menu-hover")
      .forEach(function (el) {
        el.classList.remove("sensoria-open", "jet-menu-hover");
      });
  }

  function bindJetDesktop() {
    var menus = document.querySelectorAll(".jet-menu");
    menus.forEach(function (menu) {
      if (menu.dataset.sensoriaBound === "1") return;
      menu.dataset.sensoriaBound = "1";

      menu.querySelectorAll(".jet-menu-item").forEach(function (item) {
        var submenu = item.querySelector(":scope > .jet-sub-menu, :scope > .jet-sub-mega-menu");
        if (!submenu) return;

        var leaveTimer = null;
        function open() {
          if (!isDesktop()) return;
          clearTimeout(leaveTimer);
          var parentList = item.parentElement;
          if (parentList) {
            parentList.querySelectorAll(":scope > .jet-menu-item.sensoria-open, :scope > .jet-menu-item.jet-menu-hover").forEach(function (sib) {
              if (sib !== item) sib.classList.remove("sensoria-open", "jet-menu-hover");
            });
          }
          item.classList.add("sensoria-open", "jet-menu-hover");
        }
        function scheduleClose() {
          clearTimeout(leaveTimer);
          leaveTimer = setTimeout(function () {
            item.classList.remove("sensoria-open", "jet-menu-hover");
          }, 200);
        }

        item.addEventListener("mouseenter", open);
        item.addEventListener("mouseleave", scheduleClose);
        item.addEventListener("focusin", open);
        item.addEventListener("focusout", function (e) {
          if (!item.contains(e.relatedTarget)) scheduleClose();
        });
      });
    });
  }

  function bindElementorBurger() {
    document.querySelectorAll(".elementor-menu-toggle").forEach(function (toggle) {
      if (toggle.dataset.sensoriaBound === "1") return;
      toggle.dataset.sensoriaBound = "1";

      function setOpen(open) {
        toggle.classList.toggle("elementor-active", open);
        toggle.classList.toggle("sensoria-open", open);
        toggle.setAttribute("aria-expanded", open ? "true" : "false");
        var dropdown = toggle.nextElementSibling;
        if (dropdown && (dropdown.classList.contains("elementor-nav-menu--dropdown") || dropdown.classList.contains("elementor-nav-menu__container"))) {
          dropdown.setAttribute("aria-hidden", open ? "false" : "true");
          dropdown.style.maxHeight = open ? "100vh" : "";
          dropdown.style.height = open ? "auto" : "";
          dropdown.style.transform = open ? "scaleY(1)" : "";
          dropdown.style.visibility = open ? "visible" : "";
          dropdown.style.opacity = open ? "1" : "";
          dropdown.style.display = open ? "block" : "";
          dropdown.style.setProperty("--menu-height", open ? "100vh" : "0");
        }
      }

      function onToggle(e) {
        if (isDesktop()) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        // Use our class as the source of truth so Elementor cannot desync elementor-active.
        setOpen(!toggle.classList.contains("sensoria-open"));
      }

      toggle.addEventListener("click", onToggle, true);
      toggle.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") onToggle(e);
      });
    });

    // Submenus inside the mobile dropdown
    document.querySelectorAll(".elementor-nav-menu--dropdown li.menu-item-has-children").forEach(function (item) {
      if (item.dataset.sensoriaSubBound === "1") return;
      item.dataset.sensoriaSubBound = "1";
      var link = item.querySelector(":scope > a");
      if (!link) return;
      link.addEventListener("click", function (e) {
        if (isDesktop()) return;
        var submenu = item.querySelector(":scope > ul.sub-menu");
        if (!submenu) return;
        var href = link.getAttribute("href") || "";
        var isPlaceholder = !href || href === "#" || href.endsWith("/#") || href.endsWith("#");
        // Always toggle when the caret/sub-arrow is the click target; also toggle placeholders
        var onArrow = e.target.closest && e.target.closest(".sub-arrow");
        if (onArrow || isPlaceholder) {
          e.preventDefault();
          item.classList.toggle("elementor-active");
          item.classList.toggle("sensoria-open");
        }
      });
    });
  }

  function bindAccordions() {
    document.querySelectorAll(".elementor-accordion-item, .elementor-toggle-item, .elementor-tab-title").forEach(function (titleWrap) {
      var title = titleWrap.classList.contains("elementor-tab-title")
        ? titleWrap
        : titleWrap.querySelector(":scope > .elementor-tab-title, :scope > .elementor-toggle-title, :scope .elementor-accordion-title");
      if (!title) return;
      if (title.dataset.sensoriaBound === "1") return;
      title.dataset.sensoriaBound = "1";
      title.addEventListener("click", function (e) {
        var item = title.closest(".elementor-accordion-item, .elementor-toggle-item") || title.parentElement;
        if (!item) return;
        var content = item.querySelector(".elementor-tab-content, .elementor-toggle-content");
        var opening = !title.classList.contains("elementor-active");
        // Close siblings in an accordion (not always in toggles)
        var group = item.parentElement;
        if (opening && group && group.classList.contains("elementor-accordion")) {
          group.querySelectorAll(".elementor-tab-title.elementor-active, .elementor-tab-content.elementor-active").forEach(function (el) {
            el.classList.remove("elementor-active", "sensoria-open");
          });
        }
        title.classList.toggle("elementor-active", opening);
        title.classList.toggle("sensoria-open", opening);
        title.setAttribute("aria-expanded", opening ? "true" : "false");
        if (content) {
          content.classList.toggle("elementor-active", opening);
          content.classList.toggle("sensoria-open", opening);
        }
      });
    });

    // Generic FAQ / details-like widgets used on this site
    document.querySelectorAll(".elementor-tab-title[data-tab], .faq-question, .eael-accordion-header").forEach(function (el) {
      if (el.dataset.sensoriaBound === "1") return;
      el.dataset.sensoriaBound = "1";
    });
  }

  onReady(function () {
    bindJetDesktop();
    bindElementorBurger();
    bindAccordions();
    window.addEventListener("resize", function () {
      if (isDesktop()) {
        document.querySelectorAll(".elementor-menu-toggle.elementor-active").forEach(function (t) {
          t.classList.remove("elementor-active", "sensoria-open");
          t.setAttribute("aria-expanded", "false");
        });
      } else {
        closeJetMenus();
      }
    });
  });
})();
