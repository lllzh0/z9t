(() => {
	const WEATHER = {
		clear: {
			label: "晴",
			condition: "晴朗",
			temp: 18,
			high: 21,
			low: 12,
			feels: 18,
			humidity: 38,
			wind: "2.4",
			uv: "4",
			uvLevel: "中等",
			barStart: "#83d2ff",
			barEnd: "#ffe18c",
			hourly: [
				{ icon: "clear", temp: 18, precip: 0 },
				{ icon: "clear", temp: 19, precip: 0 },
				{ icon: "clear", temp: 20, precip: 0 },
				{ icon: "clear", temp: 21, precip: 0 },
				{ icon: "clear", temp: 20, precip: 0 },
				{ icon: "clear", temp: 18, precip: 0 },
			],
			daily: [
				{ icon: "clear", low: 12, high: 21 },
				{ icon: "clear", low: 13, high: 22 },
				{ icon: "partly", low: 11, high: 20 },
				{ icon: "partly", low: 10, high: 19 },
				{ icon: "rain", low: 9, high: 17 },
			],
		},
		partly: {
			label: "多云",
			condition: "多云",
			temp: 16,
			high: 19,
			low: 11,
			feels: 15,
			humidity: 52,
			wind: "3.1",
			uv: "3",
			uvLevel: "中等",
			barStart: "#a8c9e2",
			barEnd: "#ffe4af",
			hourly: [
				{ icon: "partly", temp: 16, precip: 10 },
				{ icon: "partly", temp: 16, precip: 10 },
				{ icon: "partly", temp: 17, precip: 15 },
				{ icon: "partly", temp: 18, precip: 15 },
				{ icon: "partly", temp: 17, precip: 10 },
				{ icon: "partly", temp: 16, precip: 10 },
			],
			daily: [
				{ icon: "partly", low: 11, high: 19 },
				{ icon: "partly", low: 12, high: 20 },
				{ icon: "rain", low: 10, high: 17 },
				{ icon: "rain", low: 9, high: 16 },
				{ icon: "partly", low: 10, high: 18 },
			],
		},
		rain: {
			label: "雨",
			condition: "小雨",
			temp: 13,
			high: 15,
			low: 10,
			feels: 12,
			humidity: 86,
			wind: "5.8",
			uv: "1",
			uvLevel: "低",
			barStart: "#6fb8ef",
			barEnd: "#a9e4ff",
			hourly: [
				{ icon: "rain", temp: 13, precip: 80 },
				{ icon: "rain", temp: 13, precip: 90 },
				{ icon: "rain", temp: 12, precip: 85 },
				{ icon: "rain", temp: 12, precip: 70 },
				{ icon: "rain", temp: 11, precip: 60 },
				{ icon: "rain", temp: 11, precip: 50 },
			],
			daily: [
				{ icon: "rain", low: 10, high: 15 },
				{ icon: "rain", low: 10, high: 16 },
				{ icon: "rain", low: 9, high: 14 },
				{ icon: "partly", low: 8, high: 13 },
				{ icon: "partly", low: 9, high: 15 },
			],
		},
		snow: {
			label: "雪",
			condition: "小雪",
			temp: 1,
			high: 3,
			low: -3,
			feels: -4,
			humidity: 78,
			wind: "6.4",
			uv: "1",
			uvLevel: "低",
			barStart: "#c6ecff",
			barEnd: "#ffffff",
			hourly: [
				{ icon: "snow", temp: 1, precip: 80 },
				{ icon: "snow", temp: 0, precip: 85 },
				{ icon: "snow", temp: 0, precip: 80 },
				{ icon: "snow", temp: -1, precip: 70 },
				{ icon: "snow", temp: -1, precip: 60 },
				{ icon: "snow", temp: -2, precip: 50 },
			],
			daily: [
				{ icon: "snow", low: -3, high: 3 },
				{ icon: "snow", low: -4, high: 2 },
				{ icon: "partly", low: -5, high: 1 },
				{ icon: "clear", low: -4, high: 2 },
				{ icon: "partly", low: -2, high: 4 },
			],
		},
	};

	const ORDER = ["clear", "partly", "rain", "snow"];
	const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
	const SHORT_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
	const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
	const now = new Date();

	const card = document.getElementById("weather-card");
	const switchEl = document.getElementById("weather-switch");
	const buttons = Array.from(switchEl.querySelectorAll(".weather-option"));
	const sceneLayers = Array.from(document.querySelectorAll(".scene-layer"));
	const auraLayers = Array.from(document.querySelectorAll(".aura-layer"));
	const tempValue = document.getElementById("temp-value");
	const conditionText = document.getElementById("condition-text");
	const heroIcon = document.getElementById("hero-icon");
	const rangeText = document.getElementById("range-text");
	const feelsLike = document.getElementById("feels-like");
	const updatedAt = document.getElementById("updated-at");
	const hourlyEl = document.getElementById("hourly");
	const dailyEl = document.getElementById("daily");
	const metricsEl = document.getElementById("metrics");
	const pageDate = document.getElementById("page-date");
	const panelDate = document.getElementById("panel-date");
	const announcer = document.getElementById("announcer");

	let currentKey = "clear";

	const formatNumber = (value) => `${value < 0 ? "−" : ""}${Math.abs(value)}`;
	const formatTemp = (value) => `${formatNumber(value)}°`;
	const twoDigit = (value) => String(value).padStart(2, "0");

	function formatDate(date) {
		return `${date.getMonth() + 1}月${date.getDate()}日`;
	}

	function pageDateLabel(date) {
		return `${formatDate(date)} · ${WEEKDAYS[date.getDay()]}`;
	}

	function panelDateLabel(date) {
		return `今天 · ${formatDate(date)}`;
	}

	function updateTimeLabel(date) {
		return `更新于 ${twoDigit(date.getHours())}:${twoDigit(date.getMinutes())}`;
	}

	function hourlyLabels(date) {
		const labels = ["现在"];
		for (let index = 1; index < 6; index += 1) {
			const hour = new Date(date);
			hour.setHours(date.getHours() + index, 0, 0, 0);
			labels.push(`${twoDigit(hour.getHours())}时`);
		}
		return labels;
	}

	function dailyLabels(date) {
		const labels = ["今天"];
		for (let index = 1; index < 5; index += 1) {
			const day = new Date(date);
			day.setDate(date.getDate() + index);
			labels.push(SHORT_WEEKDAYS[day.getDay()]);
		}
		return labels;
	}

	function weatherIcon(kind, className = "") {
		return `<svg class="${className}" aria-hidden="true"><use href="#wx-${kind}"></use></svg>`;
	}

	function lineIcon(kind) {
		return `<svg aria-hidden="true"><use href="#${kind}"></use></svg>`;
	}

	function renderHourly(data) {
		const labels = hourlyLabels(now);
		hourlyEl.innerHTML = data.hourly
			.map((hour, index) => {
				const dryClass = hour.precip > 0 ? "" : " is-dry";
				const precip = hour.precip > 0 ? `${hour.precip}%` : "0%";
				return `
					<div class="hour" role="listitem">
						<span class="hour-time">${labels[index]}</span>
						${weatherIcon(hour.icon, "hour-icon")}
						<span class="hour-temp">${formatTemp(hour.temp)}</span>
						<span class="hour-precip${dryClass}">${precip}</span>
					</div>
				`;
			})
			.join("");
	}

	function renderDaily(data) {
		const labels = dailyLabels(now);
		const lows = data.daily.map((day) => day.low);
		const highs = data.daily.map((day) => day.high);
		const min = Math.min(...lows) - 1;
		const max = Math.max(...highs) + 1;
		const span = Math.max(1, max - min);

		dailyEl.innerHTML = data.daily
			.map((day, index) => {
				const low = ((day.low - min) / span) * 100;
				const width = ((day.high - day.low) / span) * 100;
				const label = labels[index];
				return `
					<div class="day-row" role="listitem" aria-label="${label}，最低 ${day.low} 度，最高 ${day.high} 度">
						<span class="day-name">${label}</span>
						${weatherIcon(day.icon, "day-icon")}
						<span class="day-low">${formatTemp(day.low)}</span>
						<span class="day-bar" aria-hidden="true">
							<span class="day-fill" style="--low: ${low.toFixed(2)}%; --span: ${width.toFixed(2)}%"></span>
						</span>
						<span class="day-high">${formatTemp(day.high)}</span>
					</div>
				`;
			})
			.join("");
	}

	function renderMetrics(data) {
		const metrics = [
			{
				icon: "i-thermometer",
				label: "体感",
				value: formatTemp(data.feels),
			},
			{
				icon: "i-drop",
				label: "湿度",
				value: `${data.humidity}<span class="metric-unit">%</span>`,
			},
			{
				icon: "i-wind",
				label: "风速",
				value: `${data.wind}<span class="metric-unit">m/s</span>`,
			},
			{
				icon: "i-sun",
				label: "紫外线",
				value: `${data.uv}<span class="metric-note">${data.uvLevel}</span>`,
			},
		];

		metricsEl.innerHTML = metrics
			.map(
				(metric) => `
					<div class="metric">
						<div class="metric-top">
							${lineIcon(metric.icon)}
							<span class="metric-label">${metric.label}</span>
						</div>
						<div class="metric-value">${metric.value}</div>
					</div>
				`,
			)
			.join("");
	}

	function animateIn(elements, delayStep, duration = 430) {
		if (reducedMotion.matches) return;
		elements.forEach((element, index) => {
			element.getAnimations().forEach((animation) => animation.cancel());
			element.animate(
				[
					{ opacity: 0, transform: "translateY(7px)" },
					{ opacity: 1, transform: "translateY(0)" },
				],
				{
					duration,
					delay: index * delayStep,
					easing: "cubic-bezier(0.22, 1, 0.36, 1)",
					fill: "both",
				},
			);
		});
	}

	function animateWeatherChange() {
		if (reducedMotion.matches) return;

		animateIn([document.querySelector(".temp-row"), document.querySelector(".condition"), document.querySelector(".range")], 45, 500);
		animateIn(Array.from(hourlyEl.children), 18, 390);
		animateIn(Array.from(dailyEl.children), 22, 390);
		animateIn(Array.from(metricsEl.children), 26, 390);
	}

	function updateSwitchState(key, focus = false) {
		const activeIndex = ORDER.indexOf(key);
		switchEl.style.setProperty("--switch-x", `${activeIndex * 100}%`);
		buttons.forEach((button, index) => {
			const selected = button.dataset.weather === key;
			button.setAttribute("aria-pressed", String(selected));
			button.tabIndex = selected ? 0 : -1;
			if (selected && focus) button.focus();
		});
	}

	function updateUrl(key) {
		const url = new URL(window.location.href);
		if (key === "clear") {
			url.searchParams.delete("weather");
		} else {
			url.searchParams.set("weather", key);
		}
		window.history.replaceState(null, "", url);
	}

	function selectWeather(key, options = {}) {
		const data = WEATHER[key];
		if (!data) return;

		currentKey = key;
		card.dataset.weather = key;
		card.style.setProperty("--bar-start", data.barStart);
		card.style.setProperty("--bar-end", data.barEnd);

		sceneLayers.forEach((layer) => layer.classList.toggle("is-active", layer.dataset.scene === key));
		auraLayers.forEach((layer) => layer.classList.toggle("is-visible", layer.dataset.aura === key));

		tempValue.textContent = formatNumber(data.temp);
		conditionText.textContent = data.condition;
		heroIcon.setAttribute("href", `#wx-${key}`);
		rangeText.textContent = `最高 ${formatTemp(data.high)} · 最低 ${formatTemp(data.low)}`;
		feelsLike.textContent = `体感 ${formatTemp(data.feels)}`;

		renderHourly(data);
		renderDaily(data);
		renderMetrics(data);
		updateSwitchState(key, Boolean(options.focus));

		if (options.updateUrl !== false) updateUrl(key);
		if (!options.initial) animateWeatherChange();

		announcer.textContent = `${data.label}，当前 ${data.temp} 摄氏度，${data.condition}，最高 ${data.high} 度，最低 ${data.low} 度。`;
		document.title = `${data.label}天气 · 上海徐汇`;
	}

	function seedPrecipitation() {
		const rainField = document.querySelector(".rain-field");
		if (rainField) {
			const fragment = document.createDocumentFragment();
			for (let index = 0; index < 52; index += 1) {
				const drop = document.createElement("i");
				drop.style.setProperty("--x", `${Math.random() * 112 - 6}%`);
				drop.style.setProperty("--length", `${12 + Math.random() * 22}px`);
				drop.style.setProperty("--speed", `${0.52 + Math.random() * 0.58}s`);
				drop.style.setProperty("--delay", `${Math.random() * -3}s`);
				drop.style.setProperty("--opacity", `${0.18 + Math.random() * 0.38}`);
				fragment.append(drop);
			}
			rainField.append(fragment);
		}

		const snowField = document.querySelector(".snow-field");
		if (snowField) {
			const fragment = document.createDocumentFragment();
			for (let index = 0; index < 38; index += 1) {
				const flake = document.createElement("i");
				const drift = Math.random() * 44 - 22;
				flake.style.setProperty("--x", `${Math.random() * 108 - 4}%`);
				flake.style.setProperty("--size", `${2 + Math.random() * 3.5}px`);
				flake.style.setProperty("--speed", `${7 + Math.random() * 6}s`);
				flake.style.setProperty("--delay", `${Math.random() * -13}s`);
				flake.style.setProperty("--drift", `${drift}px`);
				flake.style.setProperty("--drift-end", `${-drift}px`);
				flake.style.setProperty("--opacity", `${0.42 + Math.random() * 0.5}`);
				fragment.append(flake);
			}
			snowField.append(fragment);
		}
	}

	function bindSwitch() {
		buttons.forEach((button, index) => {
			button.addEventListener("click", () => {
				selectWeather(button.dataset.weather);
			});

			button.addEventListener("keydown", (event) => {
				let nextIndex;
				if (event.key === "ArrowRight" || event.key === "ArrowDown") {
					nextIndex = (index + 1) % buttons.length;
				} else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
					nextIndex = (index - 1 + buttons.length) % buttons.length;
				} else if (event.key === "Home") {
					nextIndex = 0;
				} else if (event.key === "End") {
					nextIndex = buttons.length - 1;
				}
				if (nextIndex === undefined) return;

				event.preventDefault();
				const nextButton = buttons[nextIndex];
				selectWeather(nextButton.dataset.weather, { focus: true });
			});
		});
	}

	function requestedWeather() {
		const key = new URLSearchParams(window.location.search).get("weather");
		return key && WEATHER[key] ? key : "clear";
	}

	pageDate.textContent = pageDateLabel(now);
	panelDate.textContent = panelDateLabel(now);
	updatedAt.textContent = updateTimeLabel(now);
	seedPrecipitation();
	bindSwitch();
	selectWeather(requestedWeather(), { initial: true, updateUrl: false });
})();
