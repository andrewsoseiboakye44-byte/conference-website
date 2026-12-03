<?php
// ============================================================
// Local / Apache PHP Proxy: send-sms.php
// Role-protected server-side SMS proxy for local XAMPP.
// ============================================================

header('Content-Type: application/json');
header('Cache-Control: no-store');
header('Access-Control-Allow-Methods: POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type, Authorization');

$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
$host = $_SERVER['HTTP_HOST'] ?? '';
if ($origin) {
    $parsedOrigin = parse_url($origin);
    $originHost = $parsedOrigin['host'] ?? '';
    $originPort = isset($parsedOrigin['port']) ? ':' . $parsedOrigin['port'] : '';
    if (
        strcasecmp($originHost . $originPort, $host) === 0 ||
        in_array(strtolower($originHost), ['localhost', '127.0.0.1'], true)
    ) {
        header("Access-Control-Allow-Origin: {$origin}");
        header('Vary: Origin');
    } else {
        http_response_code(403);
        echo json_encode(['error' => 'Origin not allowed.']);
        exit;
    }
}

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(200);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['error' => 'Method Not Allowed']);
    exit;
}

$rawInput = file_get_contents('php://input');
$body = json_decode($rawInput, true);
if (!is_array($body)) {
    http_response_code(400);
    echo json_encode(['error' => 'Invalid JSON body']);
    exit;
}

$supabaseUrl = 'https://rhdqrocagrkogbztwpmg.supabase.co';
$anonKey = 'sb_publishable_rmQ97GXrUaGcsGIIFrdUeg_zj_5gfeI';
$serviceRoleKey = getenv('SUPABASE_SERVICE_ROLE_KEY') ?: '';
if ($serviceRoleKey === '' && file_exists(__DIR__ . '/../.env')) {
    foreach (file(__DIR__ . '/../.env', FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
        if (strpos($line, 'SUPABASE_SERVICE_ROLE_KEY=') === 0) {
            $serviceRoleKey = trim(substr($line, strlen('SUPABASE_SERVICE_ROLE_KEY=')));
            break;
        }
    }
}

function getAuthorizationHeader(): string {
    if (!empty($_SERVER['HTTP_AUTHORIZATION'])) {
        return trim($_SERVER['HTTP_AUTHORIZATION']);
    }
    if (function_exists('apache_request_headers')) {
        $headers = apache_request_headers();
        foreach ($headers as $k => $v) {
            if (strcasecmp($k, 'Authorization') === 0) {
                return trim($v);
            }
        }
    }
    return '';
}

function verifyCaller(string $authHeader, string $supabaseUrl, string $anonKey, string $serviceRoleKey): ?array {
    if (stripos($authHeader, 'Bearer ') !== 0) {
        return null;
    }
    $jwt = trim(substr($authHeader, 7));
    if ($jwt === '' || $jwt === $anonKey) {
        return null;
    }

    $chUser = curl_init("{$supabaseUrl}/auth/v1/user");
    curl_setopt($chUser, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($chUser, CURLOPT_HTTPHEADER, [
        "apikey: {$anonKey}",
        "Authorization: Bearer {$jwt}",
    ]);
    curl_setopt($chUser, CURLOPT_TIMEOUT, 6);
    $userRes = curl_exec($chUser);
    $userCode = curl_getinfo($chUser, CURLINFO_HTTP_CODE);
    curl_close($chUser);

    if ($userCode < 200 || $userCode >= 300 || !$userRes) {
        return null;
    }
    $user = json_decode($userRes, true);
    $userId = $user['id'] ?? '';
    if (!$userId) {
        return null;
    }

    $qKey = $serviceRoleKey !== '' ? $serviceRoleKey : $anonKey;
    $qAuth = $serviceRoleKey !== '' ? $serviceRoleKey : $jwt;
    $chProf = curl_init("{$supabaseUrl}/rest/v1/profiles?id=eq." . urlencode($userId) . "&select=role,is_active");
    curl_setopt($chProf, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($chProf, CURLOPT_HTTPHEADER, [
        "apikey: {$qKey}",
        "Authorization: Bearer {$qAuth}",
    ]);
    curl_setopt($chProf, CURLOPT_TIMEOUT, 6);
    $profRes = curl_exec($chProf);
    $profCode = curl_getinfo($chProf, CURLINFO_HTTP_CODE);
    curl_close($chProf);

    if ($profCode < 200 || $profCode >= 300 || !$profRes) {
        return null;
    }
    $profs = json_decode($profRes, true);
    $prof = $profs[0] ?? null;
    $role = $prof['role'] ?? '';
    if (!empty($prof['is_active']) && ($role === 'admin' || $role === 'usher')) {
        return ['user' => $user, 'role' => $role, 'jwt' => $jwt];
    }
    return null;
}

function isSafePublicEndpointUrl(?string $rawUrl): bool {
    if (!$rawUrl) return false;
    $trimmed = trim($rawUrl);
    if (strpos($trimmed, 'provider:') === 0) return true;
    $parts = parse_url($trimmed);
    if (!$parts || empty($parts['scheme']) || empty($parts['host'])) return false;
    $scheme = strtolower($parts['scheme']);
    if ($scheme !== 'https' && $scheme !== 'http') return false;
    $host = strtolower($parts['host']);
    if (in_array($host, ['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'], true)) return false;
    if (substr($host, -6) === '.local' || substr($host, -9) === '.internal') return false;
    if (filter_var($host, FILTER_VALIDATE_IP)) {
        if (!filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) {
            return false;
        }
    }
    return true;
}

function normalizePhone($raw): string {
    $trimmed = trim((string)$raw);
    $digits = preg_replace('/\D/', '', $trimmed);
    if (strpos($trimmed, '+') === 0) {
        return $digits;
    }
    if (strpos($digits, '00') === 0) {
        return substr($digits, 2);
    }
    if (strpos($digits, '0') === 0) {
        return '233' . substr($digits, 1);
    }
    if (strpos($digits, '233') !== 0 && strlen($digits) <= 10) {
        return '233' . $digits;
    }
    return $digits;
}

$allowedCampaigns = [
    'auto_confirmation',
    'save_the_date_alert',
    'pre_event_reminder',
    'livestream_alert',
    'post_event_thank_you',
    'invite_contacts',
    'manual_send',
    'test_sms',
];

$phone = $body['phone'] ?? '';
$message = (string)($body['message'] ?? '');
$fullNameInput = (string)($body['full_name'] ?? '');
$gateway = $body['gateway'] ?? null;
$action = strtolower(trim((string)($body['action'] ?? 'send')));
$campaignType = strtolower(trim((string)($body['campaign_type'] ?? 'manual_send')));

if (!in_array($campaignType, $allowedCampaigns, true)) {
    http_response_code(400);
    echo json_encode(['error' => 'Invalid campaign_type.']);
    exit;
}

$caller = verifyCaller(getAuthorizationHeader(), $supabaseUrl, $anonKey, $serviceRoleKey);
$isConfirmation = ($campaignType === 'auto_confirmation' || $action === 'confirmation');

if (!$isConfirmation || $action === 'test') {
    if (!$caller) {
        http_response_code(401);
        echo json_encode(['error' => 'Admin authorization required.']);
        exit;
    }
    if ($caller['role'] !== 'admin') {
        http_response_code(403);
        echo json_encode(['error' => 'Only administrators can dispatch campaigns or test SMS.']);
        exit;
    }
}

if ($gateway !== null && ($caller['role'] ?? '') !== 'admin') {
    http_response_code(403);
    echo json_encode(['error' => 'Custom gateway override requires admin authorization.']);
    exit;
}

if (!empty($gateway['endpoint_url']) && !isSafePublicEndpointUrl($gateway['endpoint_url'])) {
    http_response_code(400);
    echo json_encode(['error' => 'Disallowed gateway endpoint URL.']);
    exit;
}

$normPhone = normalizePhone($phone);
if (strlen($normPhone) < 7 || strlen($normPhone) > 20) {
    http_response_code(400);
    echo json_encode(['error' => 'A valid phone number is required.']);
    exit;
}
$last9 = substr($normPhone, -9);

if ($isConfirmation && $action !== 'test') {
    $verifiedName = $fullNameInput;
    if (!$caller && $serviceRoleKey !== '') {
        $fifteenMinAgo = gmdate('c', time() - 15 * 60);
        $chReg = curl_init("{$supabaseUrl}/rest/v1/registrants?contact_phone=ilike.*" . urlencode($last9) . "&created_at=gte." . urlencode($fifteenMinAgo) . "&select=id,full_name&order=created_at.desc&limit=1");
        curl_setopt($chReg, CURLOPT_RETURNTRANSFER, true);
        curl_setopt($chReg, CURLOPT_HTTPHEADER, ["apikey: {$serviceRoleKey}", "Authorization: Bearer {$serviceRoleKey}"]);
        curl_setopt($chReg, CURLOPT_TIMEOUT, 6);
        $regRes = curl_exec($chReg);
        $regCode = curl_getinfo($chReg, CURLINFO_HTTP_CODE);
        curl_close($chReg);
        $regs = ($regCode === 200 && $regRes) ? json_decode($regRes, true) : [];
        if (empty($regs)) {
            http_response_code(403);
            echo json_encode(['error' => 'Confirmation SMS is only permitted immediately after registration.']);
            exit;
        }
        $verifiedName = $regs[0]['full_name'] ?? $verifiedName;

        $chLog = curl_init("{$supabaseUrl}/rest/v1/sms_logs?recipient_phone=ilike.*" . urlencode($last9) . "&campaign_type=eq.auto_confirmation&status=eq.sent&sent_at=gte." . urlencode($fifteenMinAgo) . "&select=id&limit=1");
        curl_setopt($chLog, CURLOPT_RETURNTRANSFER, true);
        curl_setopt($chLog, CURLOPT_HTTPHEADER, ["apikey: {$serviceRoleKey}", "Authorization: Bearer {$serviceRoleKey}"]);
        curl_setopt($chLog, CURLOPT_TIMEOUT, 6);
        $logRes = curl_exec($chLog);
        $logCode = curl_getinfo($chLog, CURLINFO_HTTP_CODE);
        curl_close($chLog);
        $logs = ($logCode === 200 && $logRes) ? json_decode($logRes, true) : [];
        if (!empty($logs)) {
            echo json_encode(['ok' => true, 'status' => 'sent', 'deduplicated' => true]);
            exit;
        }
    }

    $confName = 'the Annual Conference';
    $cleanVenue = '';
    $chMeta = curl_init("{$supabaseUrl}/rest/v1/conference_settings?select=conference_name,venue&limit=1");
    curl_setopt($chMeta, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($chMeta, CURLOPT_HTTPHEADER, ["apikey: {$anonKey}", "Authorization: Bearer {$anonKey}"]);
    curl_setopt($chMeta, CURLOPT_TIMEOUT, 5);
    $metaRes = curl_exec($chMeta);
    $metaCode = curl_getinfo($chMeta, CURLINFO_HTTP_CODE);
    curl_close($chMeta);
    if ($metaCode === 200 && $metaRes) {
        $metaList = json_decode($metaRes, true);
        if (!empty($metaList[0]['conference_name'])) $confName = trim($metaList[0]['conference_name']);
        if (!empty($metaList[0]['venue'])) {
            $v = trim($metaList[0]['venue']);
            $cleanVenue = strlen($v) > 40 ? substr($v, 0, 37) . '...' : $v;
        }
    }

    $cleanName = preg_replace('/https?:\/\/\S+|www\.\S+/i', '', $verifiedName);
    $cleanName = trim(preg_replace('/[\r\n\t<>]+/', ' ', $cleanName));
    $cleanName = $cleanName !== '' ? substr($cleanName, 0, 60) : 'there';

    $message = "Hi {$cleanName}, your registration for {$confName} is confirmed!";
    if ($cleanVenue !== '') {
        $message .= " Venue: {$cleanVenue}.";
    }
    $message .= ' Present your name or pass at the entrance. See you there!';
} else {
    if (strlen($message) > 1000) {
        http_response_code(400);
        echo json_encode(['error' => 'Message exceeds maximum length of 1000 characters.']);
        exit;
    }
}

function fetchActiveGatewayFromSupabase(string $supabaseUrl, string $anonKey, string $serviceRoleKey, ?array $caller): ?array {
    $headers = null;
    if ($serviceRoleKey !== '') {
        $headers = ["apikey: {$serviceRoleKey}", "Authorization: Bearer {$serviceRoleKey}"];
    } elseif (($caller['role'] ?? '') === 'admin' && !empty($caller['jwt'])) {
        $headers = ["apikey: {$anonKey}", "Authorization: Bearer {$caller['jwt']}"];
    }

    if ($headers !== null) {
        $ch = curl_init("{$supabaseUrl}/rest/v1/sms_gateway_settings?is_active=eq.true&limit=1");
        curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
        curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
        curl_setopt($ch, CURLOPT_TIMEOUT, 6);
        $response = curl_exec($ch);
        $code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);

        if ($code === 200 && $response) {
            $list = json_decode($response, true);
            if (!empty($list) && (!empty($list[0]['api_key_encrypted']) || !empty($list[0]['api_key']))) {
                $item = $list[0];
                $prov = strtolower(trim($item['provider'] ?? 'mnotify'));
                $endp = trim($item['endpoint_url'] ?? '');
                if (strpos($endp, 'provider:') === 0) {
                    $prov = strtolower(trim(substr($endp, 9)));
                    $endp = '';
                }
                return [
                    'provider' => $prov,
                    'sender_id' => $item['sender_id'] ?? 'CONFERENCE',
                    'api_key' => $item['api_key_encrypted'] ?? $item['api_key'] ?? '',
                    'api_secret' => $item['api_secret_encrypted'] ?? $item['api_secret'] ?? '',
                    'endpoint_url' => (strpos($endp, 'http') === 0) ? $endp : null,
                ];
            }
        }
    }

    return null;
}

if (!$gateway || empty($gateway['api_key'])) {
    $gateway = fetchActiveGatewayFromSupabase($supabaseUrl, $anonKey, $serviceRoleKey, $caller);
}

if (!$gateway || empty($gateway['api_key'])) {
    http_response_code(400);
    echo json_encode(['error' => 'No SMS gateway credentials available on server. Configure SUPABASE_SERVICE_ROLE_KEY or save gateway as Admin.']);
    exit;
}

$provider = strtolower(trim($gateway['provider'] ?? 'mnotify'));
$endpoint = trim($gateway['endpoint_url'] ?? '');
if (strpos($endpoint, 'provider:') === 0) {
    $provider = strtolower(trim(substr($endpoint, 9)));
    $endpoint = '';
}
if (($provider === 'custom' || empty($provider)) && (empty($endpoint) || strpos($endpoint, 'http') !== 0)) {
    $provider = 'mnotify';
}

$apiKey = trim($gateway['api_key'] ?? '');
$apiSecret = trim($gateway['api_secret'] ?? '');
$senderId = trim($gateway['sender_id'] ?? 'CONFERENCE');

if ($action === 'test' && empty($message)) {
    $message = "Test SMS from {$senderId}! Your SMS gateway is active and working.";
}

$ok = false;
$error = null;
$responseData = null;

if ($provider === 'arkesel') {
    $url = 'https://sms.arkesel.com/api/v2/sms/send';
    $payload = json_encode([
        'sender' => $senderId,
        'message' => $message,
        'recipients' => [$normPhone]
    ]);

    $ch = curl_init($url);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_POST, true);
    curl_setopt($ch, CURLOPT_POSTFIELDS, $payload);
    curl_setopt($ch, CURLOPT_HTTPHEADER, ['api-key: ' . $apiKey, 'Content-Type: application/json']);
    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    $json = json_decode($response, true);
    if ($httpCode >= 200 && $httpCode < 300 && isset($json['status']) && $json['status'] !== 'error') {
        $ok = true;
        $responseData = $json;
    } else {
        $v1Url = "https://sms.arkesel.com/sms/api?action=send-sms&api_key=" . urlencode($apiKey) . "&to=" . urlencode($normPhone) . "&from=" . urlencode($senderId) . "&sms=" . urlencode($message);
        $ch2 = curl_init($v1Url);
        curl_setopt($ch2, CURLOPT_RETURNTRANSFER, true);
        $v1Res = curl_exec($ch2);
        $v1Code = curl_getinfo($ch2, CURLINFO_HTTP_CODE);
        curl_close($ch2);

        $v1Json = json_decode($v1Res, true);
        if ($v1Code >= 200 && $v1Code < 300 && isset($v1Json['code']) && in_array((string)$v1Json['code'], ['ok', '100'], true)) {
            $ok = true;
            $responseData = $v1Json;
        } else {
            $error = $json['message'] ?? $v1Json['message'] ?? "Arkesel error (HTTP $httpCode)";
        }
    }
} elseif ($provider === 'mnotify') {
    $mnotifyPhone = (strpos($normPhone, '233') === 0 && strlen($normPhone) === 12) ? '0' . substr($normPhone, 3) : $normPhone;
    $url = 'https://api.mnotify.com/api/sms/quick?key=' . urlencode($apiKey);
    $payload = json_encode([
        'recipient' => [$mnotifyPhone],
        'sender' => $senderId,
        'message' => $message,
        'is_schedule' => false
    ]);

    $ch = curl_init($url);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_POST, true);
    curl_setopt($ch, CURLOPT_POSTFIELDS, $payload);
    curl_setopt($ch, CURLOPT_HTTPHEADER, ['Content-Type: application/json']);
    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    $json = json_decode($response, true);
    if ($httpCode >= 200 && $httpCode < 300 && isset($json['status']) && ($json['status'] === 'success' || (isset($json['code']) && (string)$json['code'] === '1000'))) {
        $ok = true;
        $responseData = $json;
    } else {
        $v1Url = "https://apps.mnotify.net/smsapi?key=" . urlencode($apiKey) . "&to=" . urlencode($mnotifyPhone) . "&msg=" . urlencode($message) . "&sender_id=" . urlencode($senderId);
        $ch2 = curl_init($v1Url);
        curl_setopt($ch2, CURLOPT_RETURNTRANSFER, true);
        $v1Res = curl_exec($ch2);
        $v1Code = curl_getinfo($ch2, CURLINFO_HTTP_CODE);
        curl_close($ch2);

        $v1Json = json_decode($v1Res, true);
        if ($v1Code >= 200 && $v1Code < 300 && (!isset($v1Json['status']) || $v1Json['status'] === 'success' || (isset($v1Json['code']) && (string)$v1Json['code'] === '1000'))) {
            $ok = true;
            $responseData = $v1Json ?: ['ok' => true];
        } else {
            $error = $json['error'] ?? $json['message'] ?? $v1Json['message'] ?? $v1Json['error'] ?? "mNotify error (HTTP $httpCode)";
        }
    }
} elseif ($provider === 'hubtel') {
    $auth = base64_encode("{$apiKey}:{$apiSecret}");
    $params = http_build_query([
        'From' => $senderId,
        'To' => $normPhone,
        'Content' => $message,
        'ClientId' => $apiKey,
        'ClientSecret' => $apiSecret
    ]);
    $url = "https://smsc.hubtel.com/v1/messages/send?{$params}";
    $ch = curl_init($url);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_HTTPHEADER, ["Authorization: Basic {$auth}"]);
    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    if ($httpCode >= 200 && $httpCode < 300) {
        $ok = true;
    } else {
        $json = json_decode($response, true);
        $error = $json['message'] ?? "Hubtel error (HTTP $httpCode)";
    }
} elseif ($provider === 'africastalking') {
    $url = 'https://api.africastalking.com/version1/messaging';
    $postData = http_build_query([
        'username' => $apiSecret ?: 'sandbox',
        'to' => '+' . $normPhone,
        'message' => $message,
        'from' => $senderId
    ]);
    $ch = curl_init($url);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_POST, true);
    curl_setopt($ch, CURLOPT_POSTFIELDS, $postData);
    curl_setopt($ch, CURLOPT_HTTPHEADER, ['apiKey: ' . $apiKey, 'Content-Type: application/x-www-form-urlencoded', 'Accept: application/json']);
    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    $json = json_decode($response, true);
    $recip = $json['SMSMessageData']['Recipients'][0] ?? null;
    if ($httpCode >= 200 && $httpCode < 300 && isset($recip['status']) && $recip['status'] === 'Success') {
        $ok = true;
    } else {
        $error = $recip['status'] ?? $json['SMSMessageData']['Message'] ?? "Africa's Talking error (HTTP $httpCode)";
    }
} elseif ($provider === 'twilio') {
    $accountSid = $apiSecret;
    $url = "https://api.twilio.com/2010-04-01/Accounts/" . urlencode($accountSid) . "/Messages.json";
    $auth = base64_encode("{$accountSid}:{$apiKey}");
    $postData = http_build_query(['To' => '+' . $normPhone, 'From' => $senderId, 'Body' => $message]);
    $ch = curl_init($url);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_POST, true);
    curl_setopt($ch, CURLOPT_POSTFIELDS, $postData);
    curl_setopt($ch, CURLOPT_HTTPHEADER, ["Authorization: Basic {$auth}", 'Content-Type: application/x-www-form-urlencoded']);
    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    $json = json_decode($response, true);
    if ($httpCode >= 200 && $httpCode < 300) {
        $ok = true;
    } else {
        $error = $json['message'] ?? "Twilio error (HTTP $httpCode)";
    }
} elseif ($provider === 'vonage') {
    $url = 'https://rest.nexmo.com/sms/json';
    $payload = json_encode(['api_key' => $apiKey, 'api_secret' => $apiSecret, 'to' => $normPhone, 'from' => $senderId, 'text' => $message]);
    $ch = curl_init($url);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_POST, true);
    curl_setopt($ch, CURLOPT_POSTFIELDS, $payload);
    curl_setopt($ch, CURLOPT_HTTPHEADER, ['Content-Type: application/json']);
    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    $json = json_decode($response, true);
    if ($httpCode >= 200 && $httpCode < 300 && ($json['messages'][0]['status'] ?? null) === '0') {
        $ok = true;
    } else {
        $error = $json['messages'][0]['error-text'] ?? "Vonage error (HTTP $httpCode)";
    }
} else {
    $customEndpoint = $endpoint ?: 'https://api.smsghana.com/v1/sms/send';
    if (!isSafePublicEndpointUrl($customEndpoint)) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'Custom gateway endpoint URL is invalid or disallowed.', 'provider' => $provider]);
        exit;
    }
    $finalUrl = str_replace(
        ['{API_KEY}', '{SENDER_ID}', '{TO}', '{MESSAGE}'],
        [urlencode($apiKey), urlencode($senderId), urlencode($normPhone), urlencode($message)],
        $customEndpoint
    );
    if (strpos($finalUrl, urlencode($normPhone)) === false) {
        $sep = strpos($finalUrl, '?') !== false ? '&' : '?';
        $finalUrl .= "{$sep}key=" . urlencode($apiKey) . "&sender=" . urlencode($senderId) . "&to=" . urlencode($normPhone) . "&message=" . urlencode($message);
    }

    $ch = curl_init($finalUrl);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    if ($httpCode >= 200 && $httpCode < 300) {
        $ok = true;
    } else {
        $error = "Custom Gateway error (HTTP $httpCode)";
    }
}

if (!$ok) {
    http_response_code(422);
    echo json_encode(['ok' => false, 'error' => $error, 'provider' => $provider]);
} else {
    echo json_encode(['ok' => true, 'status' => 'sent', 'provider' => $provider]);
}
