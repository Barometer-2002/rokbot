package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.InetAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Local OkHttp bridge for the RN Bot detail top "Model & Status" card
 * ({@code https://rokbot.local/bot/profile} and {@code https://rokbot.local/bot/action}).
 *
 * Pure formatting/parsing/routing helpers live as static methods using only {@code java.*} and
 * {@code org.json.*} so they can be unit-tested directly on a plain JVM.
 */
public final class BotProfileCardBridge {
    static final String BRIDGE_HOST = "rokbot.local";
    static final String PATH_PROFILE = "/bot/profile";
    static final String PATH_ACTION = "/bot/action";
    static final int MAX_ACTION_BYTES = 8192;

    static final String ACTION_MODEL = "model";
    static final String ACTION_CONNECTION = "connection";
    static final String ACTION_USAGE = "usage";

    private static final long MODEL_CACHE_TTL_MS = 10_000L;
    private static final long PARALLEL_FETCH_TIMEOUT_MS = 8_000L;

    private static final Object CACHE_LOCK = new Object();
    private static String sCachedModelScope;
    private static JSONObject sCachedModelConfig;
    private static long sCachedModelAtMs;

    static final class BridgeResponse {
        final int statusCode;
        final String jsonBody;

        BridgeResponse(int statusCode, String jsonBody) {
            this.statusCode = statusCode;
            this.jsonBody = jsonBody != null ? jsonBody : "{}";
        }
    }

    static final class ActionRequest {
        final String action;
        final String agentId;
        final String agentName;

        ActionRequest(String action, String agentId, String agentName) {
            this.action = action != null ? action : "";
            this.agentId = agentId != null ? agentId : "";
            this.agentName = agentName != null ? agentName : "";
        }
    }

    private BotProfileCardBridge() {}

    static boolean isBridgeRequest(String scheme, String host, String path) {
        return "https".equalsIgnoreCase(scheme)
                && BRIDGE_HOST.equalsIgnoreCase(host)
                && (PATH_PROFILE.equals(path) || PATH_ACTION.equals(path));
    }

    static void invalidateCache() {
        synchronized (CACHE_LOCK) {
            sCachedModelScope = null;
            sCachedModelConfig = null;
            sCachedModelAtMs = 0L;
        }
    }

    static BridgeResponse handleHttpRequest(Context context, String method, String path, String rawUrl, byte[] bodyBytes) {
        if (PATH_PROFILE.equals(path)) {
            if (method != null && !"GET".equalsIgnoreCase(method)) {
                return new BridgeResponse(405, "{\"ok\":false,\"error\":\"method_not_allowed\"}");
            }
            return handleProfile(context, rawUrl);
        }
        if (PATH_ACTION.equals(path)) {
            if (!"POST".equalsIgnoreCase(method)) {
                return new BridgeResponse(405, "{\"ok\":false,\"error\":\"method_not_allowed\"}");
            }
            return handleAction(context, bodyBytes);
        }
        return new BridgeResponse(404, "{\"ok\":false,\"error\":\"not_found\"}");
    }

    private static BridgeResponse handleProfile(Context context, String rawUrl) {
        Map<String, String> query = parseQueryParams(rawUrl);
        String agentId = trimToEmpty(query.get("agentId"));
        String isGroup = trimToEmpty(query.get("isGroup"));
        if (agentId.isEmpty() || "1".equals(isGroup) || "true".equalsIgnoreCase(isGroup)) {
            return new BridgeResponse(200, "{\"ok\":false,\"reason\":\"not_bot\"}");
        }

        boolean zh = Localize.isChinese(context);
        boolean paired = false;
        try {
            paired = context != null && Storage.isPaired(context);
        } catch (Throwable ignored) {}

        String connectionDetail = buildConnectionDetailLocal(context, paired, zh);

        if (!paired) {
            String notPaired = zh ? "未配对" : "Not paired";
            JSONObject payload = buildProfilePayload(notPaired, connectionDetail, notPaired, zh);
            return new BridgeResponse(200, payload.toString());
        }

        // Fetch /local/model and /local/usage/report in parallel so the card paints promptly.
        final JSONObject[] usageHolder = new JSONObject[1];
        final int[] usageErr = new int[1];
        Thread usageThread = new Thread(() -> {
            try {
                usageHolder[0] = HostApiClient.getUsageReport(
                        context,
                        "today",
                        null,
                        null,
                        Collections.singletonMap("agent", agentId),
                        0,
                        0);
            } catch (HostApiClient.ApiException ae) {
                usageErr[0] = ae.statusCode;
            } catch (Throwable t) {
                usageErr[0] = -1;
            }
        }, "RokBotCardUsage");
        usageThread.start();

        JSONObject modelConfig = null;
        int modelErr = 0;
        try {
            modelConfig = fetchModelConfigWithCache(context);
        } catch (HostApiClient.ApiException ae) {
            modelErr = ae.statusCode;
        } catch (Throwable t) {
            modelErr = -1;
        }

        try {
            usageThread.join(PARALLEL_FETCH_TIMEOUT_MS);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
        }

        String modelDetail = formatModelDetail(modelConfig, agentId, modelErr, zh);
        String usageDetail = formatUsageDetail(usageHolder[0], usageErr[0], zh);
        JSONObject payload = buildProfilePayload(modelDetail, connectionDetail, usageDetail, zh);
        return new BridgeResponse(200, payload.toString());
    }

    private static JSONObject fetchModelConfigWithCache(Context context) throws Exception {
        String scope = "";
        try {
            String dev = Storage.getDeviceId(context);
            scope = dev != null ? dev : "";
        } catch (Throwable ignored) {}
        long now = System.currentTimeMillis();
        synchronized (CACHE_LOCK) {
            if (sCachedModelConfig != null
                    && scope.equals(sCachedModelScope)
                    && now >= sCachedModelAtMs
                    && (now - sCachedModelAtMs) < MODEL_CACHE_TTL_MS) {
                return sCachedModelConfig;
            }
        }
        JSONObject fresh = HostApiClient.getModelConfig(context, null);
        if (fresh != null) {
            synchronized (CACHE_LOCK) {
                sCachedModelScope = scope;
                sCachedModelConfig = fresh;
                sCachedModelAtMs = System.currentTimeMillis();
            }
        }
        return fresh;
    }

    private static String buildConnectionDetailLocal(Context context, boolean paired, boolean zh) {
        if (!paired || context == null) {
            return formatConnectionDetail(false, false, false, false, "unknown", "RokBot Host", zh);
        }
        boolean tailcat = false;
        String gatewayUrl = "";
        String hostName = null;
        try { tailcat = Storage.isTailcatEnabled(context); } catch (Throwable ignored) {}
        try { gatewayUrl = Storage.getGatewayUrl(context); } catch (Throwable ignored) {}
        try { hostName = HostProfile.hostName(context); } catch (Throwable ignored) {}

        boolean connected;
        boolean connecting = false;
        String transportPath;
        if (tailcat) {
            TailcatManager tm = TailcatManager.get();
            boolean hasTunnel = tm.hasActiveTunnelSnapshot();
            connected = tm.isHealthySnapshot();
            connecting = hasTunnel && !connected;
            transportPath = tm.getTransportPath(context);
        } else {
            String token = null;
            try { token = Storage.getToken(context); } catch (Throwable ignored) {}
            connected = token != null && !token.isEmpty();
            transportPath = classifyHttpRouteNoDns(gatewayUrl);
        }
        return formatConnectionDetail(true, tailcat, connected, connecting, transportPath, hostName, zh);
    }

    private static BridgeResponse handleAction(Context context, byte[] bodyBytes) {
        ActionRequest req = parseActionRequest(bodyBytes);
        String target = resolveActionTarget(req.action);
        if (target == null) {
            return new BridgeResponse(400, "{\"ok\":false,\"error\":\"unknown_action\"}");
        }
        if (context != null) {
            dispatchAction(context, req);
        }
        try {
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("action", req.action);
            return new BridgeResponse(200, out.toString());
        } catch (Throwable t) {
            return new BridgeResponse(200, "{\"ok\":true}");
        }
    }

    private static void dispatchAction(Context context, ActionRequest req) {
        new Handler(Looper.getMainLooper()).post(() -> {
            try {
                Activity active = RokBotBootstrap.getActiveActivity();
                Context launcher = active != null ? active : context.getApplicationContext();
                if (launcher == null) return;

                Intent intent;
                if (ACTION_MODEL.equals(req.action)) {
                    intent = new Intent(launcher, ModelsActivity.class);
                    if (!req.agentId.isEmpty()) intent.putExtra(ModelsActivity.EXTRA_AGENT_ID, req.agentId);
                    if (!req.agentName.isEmpty()) intent.putExtra(ModelsActivity.EXTRA_AGENT_NAME, req.agentName);
                } else if (ACTION_CONNECTION.equals(req.action)) {
                    intent = new Intent(launcher, PairingActivity.class);
                    intent.putExtra(PairingActivity.EXTRA_SHOW_SETTINGS, true);
                    intent.putExtra(PairingActivity.EXTRA_FROM_RN_MODAL, true);
                } else if (ACTION_USAGE.equals(req.action)) {
                    intent = new Intent(launcher, UsageActivity.class);
                    intent.putExtra(UsageActivity.EXTRA_RANGE, "today");
                    if (!req.agentId.isEmpty()) intent.putExtra(UsageActivity.EXTRA_AGENT_ID, req.agentId);
                } else {
                    return;
                }

                if (active == null) {
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                }
                launcher.startActivity(intent);
            } catch (Throwable ignored) {}
        });
    }

    // ---------------------------------------------------------------- pure helpers (JVM testable)

    static Map<String, String> parseQueryParams(String rawUrl) {
        Map<String, String> out = new LinkedHashMap<>();
        if (rawUrl == null || rawUrl.isEmpty()) return out;
        int q = rawUrl.indexOf('?');
        if (q < 0 || q + 1 >= rawUrl.length()) return out;
        int hash = rawUrl.indexOf('#', q);
        String query = hash > q ? rawUrl.substring(q + 1, hash) : rawUrl.substring(q + 1);
        for (String pair : query.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String rawKey = eq >= 0 ? pair.substring(0, eq) : pair;
            String rawVal = eq >= 0 ? pair.substring(eq + 1) : "";
            String key = urlDecode(rawKey);
            if (!key.isEmpty()) {
                out.put(key, urlDecode(rawVal));
            }
        }
        return out;
    }

    private static String urlDecode(String value) {
        if (value == null || value.isEmpty()) return "";
        try {
            return URLDecoder.decode(value, StandardCharsets.UTF_8.name());
        } catch (Throwable t) {
            return value;
        }
    }

    static ActionRequest parseActionRequest(byte[] bodyBytes) {
        if (bodyBytes == null || bodyBytes.length == 0) {
            return new ActionRequest("", "", "");
        }
        try {
            JSONObject obj = new JSONObject(new String(bodyBytes, StandardCharsets.UTF_8));
            return new ActionRequest(
                    trimToEmpty(obj.optString("action", "")),
                    trimToEmpty(obj.optString("agentId", "")),
                    trimToEmpty(obj.optString("agentName", "")));
        } catch (Throwable t) {
            return new ActionRequest("", "", "");
        }
    }

    static String resolveActionTarget(String action) {
        if (ACTION_MODEL.equals(action)) return "ModelsActivity";
        if (ACTION_CONNECTION.equals(action)) return "PairingActivity";
        if (ACTION_USAGE.equals(action)) return "UsageActivity";
        return null;
    }

    static String formatModelDetail(JSONObject modelConfig, String agentId, int errorStatusCode, boolean zh) {
        if (errorStatusCode == 403) {
            return zh ? "需管理员权限查看" : "Admin permission required";
        }
        if (modelConfig == null) {
            return zh ? "暂无法获取模型配置" : "Model config unavailable";
        }
        JSONObject cfg = modelConfig.optJSONObject("config");
        if (cfg == null) cfg = modelConfig;

        if (modelConfig.optBoolean("adminRequired", false)
                || (modelConfig.has("canConfigureModel")
                && !modelConfig.optBoolean("canConfigureModel", true)
                && cfg.optJSONObject("defaultRoute") == null
                && (cfg.optJSONArray("profiles") == null || cfg.optJSONArray("profiles").length() == 0)
                && trimToEmpty(cfg.optString("model", "")).isEmpty())) {
            return zh ? "需管理员权限查看" : "Admin permission required";
        }

        Map<String, JSONObject> profilesById = new HashMap<>();
        JSONArray profiles = cfg.optJSONArray("profiles");
        if (profiles != null) {
            for (int i = 0; i < profiles.length(); i++) {
                JSONObject pf = profiles.optJSONObject(i);
                if (pf == null) continue;
                String id = trimToEmpty(pf.optString("id", ""));
                if (!id.isEmpty()) profilesById.put(id, pf);
            }
        }

        String safeAgentId = trimToEmpty(agentId);
        JSONObject botRoutes = cfg.optJSONObject("botRoutes");
        JSONObject botRoute = (botRoutes != null && !safeAgentId.isEmpty()) ? botRoutes.optJSONObject(safeAgentId) : null;
        if (botRoute != null) {
            String dedicated = formatRouteSummary(botRoute, profilesById, zh);
            if (!dedicated.isEmpty()) {
                return dedicated;
            }
        }

        JSONObject defaultRoute = cfg.optJSONObject("defaultRoute");
        String defaultSummary = formatRouteSummary(defaultRoute, profilesById, zh);
        if (defaultSummary.isEmpty()) {
            String legacyModel = trimToEmpty(cfg.optString("model", ""));
            if (!legacyModel.isEmpty()) defaultSummary = legacyModel;
        }
        if (!defaultSummary.isEmpty()) {
            return zh
                    ? ("跟随默认模型（" + defaultSummary + "）")
                    : ("Follow default (" + defaultSummary + ")");
        }
        return zh ? "未配置模型" : "Model not configured";
    }

    private static String formatRouteSummary(JSONObject route, Map<String, JSONObject> profilesById, boolean zh) {
        if (route == null) return "";
        String profileId = trimToEmpty(route.optString("profileId", ""));
        if (profileId.isEmpty()) return "";
        JSONObject profile = profilesById != null ? profilesById.get(profileId) : null;
        String display = "";
        if (profile != null) {
            display = trimToEmpty(profile.optString("name", ""));
            if (display.isEmpty()) display = trimToEmpty(profile.optString("model", ""));
        }
        if (display.isEmpty()) display = profileId;

        String effort = trimToEmpty(route.optString("effort", ""));
        String effortLabel = formatEffort(effort, zh);
        return effortLabel.isEmpty() ? display : (display + " · " + effortLabel);
    }

    private static String formatEffort(String effort, boolean zh) {
        if (effort == null || effort.isEmpty() || "default".equals(effort)) return "";
        if (!zh) return effort;
        switch (effort) {
            case "none": return "无推理";
            case "minimal": return "极低";
            case "low": return "低";
            case "medium": return "中";
            case "high": return "高";
            case "xhigh": return "极高";
            case "max": return "最大";
            default: return effort;
        }
    }

    static String formatConnectionDetail(
            boolean paired,
            boolean tailcat,
            boolean connected,
            boolean connecting,
            String transportPath,
            String hostName,
            boolean zh) {
        if (!paired) {
            return zh ? "未配对" : "Not paired";
        }
        List<String> parts = new ArrayList<>(4);
        if (connected) {
            parts.add(zh ? "已连接" : "Connected");
        } else if (connecting) {
            parts.add(zh ? "连接中" : "Connecting");
        } else {
            parts.add(zh ? "等待重连" : "Reconnecting");
        }
        parts.add(zh ? "已配对" : "Paired");

        String routeLabel = formatTransportLabel(tailcat, transportPath, zh);
        if (!routeLabel.isEmpty()) {
            parts.add(routeLabel);
        }

        String host = trimToEmpty(hostName);
        parts.add(host.isEmpty() ? "RokBot Host" : host);
        return String.join(" · ", parts);
    }

    private static String formatTransportLabel(boolean tailcat, String transportPath, boolean zh) {
        if ("direct".equals(transportPath)) {
            return zh ? "直连" : "Direct";
        }
        if ("relay".equals(transportPath)) {
            return zh ? "中继" : "Relay";
        }
        if (tailcat) {
            return "Tailcat";
        }
        return "";
    }

    /**
     * Classifies an HTTP(S) Host URL as {@code direct}, {@code relay}, or {@code unknown} without
     * performing DNS lookups so the connection row renders instantaneously on-device.
     */
    static String classifyHttpRouteNoDns(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return "unknown";
        String host;
        try {
            URI uri = new URI(rawUrl.trim());
            host = uri.getHost();
        } catch (Throwable t) {
            return "unknown";
        }
        if (host == null || host.isEmpty()) return "unknown";
        String h = host.toLowerCase(Locale.ROOT);
        if (h.startsWith("[") && h.endsWith("]") && h.length() > 2) {
            h = h.substring(1, h.length() - 1);
        }
        if (h.equals("localhost") || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home.arpa")) {
            return "direct";
        }
        boolean v4 = h.matches("\\d{1,3}(\\.\\d{1,3}){3}");
        boolean v6 = h.indexOf(':') >= 0 && h.matches("[0-9a-f:.%a-z]+");
        if (v4 || v6) {
            try {
                InetAddress addr = InetAddress.getByName(h);
                return isPrivateAddress(addr) ? "direct" : "relay";
            } catch (Throwable t) {
                return "unknown";
            }
        }
        return "relay";
    }

    private static boolean isPrivateAddress(InetAddress a) {
        if (a.isLoopbackAddress() || a.isSiteLocalAddress() || a.isLinkLocalAddress() || a.isAnyLocalAddress()) {
            return true;
        }
        byte[] b = a.getAddress();
        if (b.length == 4) {
            int b0 = b[0] & 0xff;
            int b1 = b[1] & 0xff;
            return b0 == 100 && b1 >= 64 && b1 <= 127;
        }
        return b.length == 16 && (b[0] & 0xfe) == 0xfc;
    }

    static String formatUsageDetail(JSONObject usageJson, int errorStatusCode, boolean zh) {
        if (errorStatusCode == 404) {
            return zh ? "今日用量暂不可用（需升级 Host）" : "Today's usage unavailable (update Host)";
        }
        if (errorStatusCode == 403) {
            return zh ? "需管理员权限查看" : "Admin permission required";
        }
        if (usageJson == null) {
            return zh ? "今日用量暂不可用" : "Today's usage unavailable";
        }
        JSONObject totals = usageJson.optJSONObject("totals");
        if (totals == null) totals = usageJson;
        long total = totals.has("total")
                ? Math.max(0L, totals.optLong("total", 0L))
                : Math.max(0L, totals.optLong("input", 0L)) + Math.max(0L, totals.optLong("output", 0L));
        long requests = Math.max(0L, totals.optLong("requests", 0L));
        String tokText = UsageModel.formatCount(total, zh);
        String reqText = UsageModel.withRequestUnit(UsageModel.formatCount(requests, zh), requests, zh);
        return zh
                ? ("今日 " + tokText + " tokens · " + reqText)
                : ("Today " + tokText + " tokens · " + reqText);
    }

    static JSONObject buildProfilePayload(
            String modelDetail,
            String connectionDetail,
            String usageDetail,
            boolean zh) {
        JSONObject root = new JSONObject();
        try {
            root.put("ok", true);
            root.put("header", zh ? "模型与状态" : "Model & Status");
            JSONArray rows = new JSONArray();
            rows.put(buildRow(ACTION_MODEL, zh ? "模型" : "Model", modelDetail, ACTION_MODEL));
            rows.put(buildRow(ACTION_CONNECTION, zh ? "连接与配对" : "Connection & Pairing", connectionDetail, ACTION_CONNECTION));
            rows.put(buildRow(ACTION_USAGE, zh ? "用量" : "Usage", usageDetail, ACTION_USAGE));
            root.put("rows", rows);
        } catch (Throwable ignored) {}
        return root;
    }

    private static JSONObject buildRow(String key, String label, String detail, String action) throws Exception {
        JSONObject row = new JSONObject();
        row.put("key", key);
        row.put("label", label);
        row.put("detail", detail != null ? detail : "");
        row.put("action", action);
        return row;
    }

    private static String trimToEmpty(String s) {
        return s == null ? "" : s.trim();
    }
}
