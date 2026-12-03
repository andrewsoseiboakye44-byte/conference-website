<?php
// ============================================================
// Local / Apache PHP Proxy: create-usher.php
// Admin-only server-side usher account helper for local XAMPP.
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

$supabaseUrl = 'https://rhdqrocagrkogbztwpmg.supabase.co';
$anonKey = 'sb_publishable_rmQ97GXrUaGcsGIIFrdUeg_zj_5gfeI';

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

function verifyAdminCaller(string $authHeader, string $supabaseUrl, string $anonKey): ?array {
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

    $chProf = curl_init("{$supabaseUrl}/rest/v1/profiles?id=eq." . urlencode($userId) . "&select=role,is_active");
    curl_setopt($chProf, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($chProf, CURLOPT_HTTPHEADER, [
        "apikey: {$anonKey}",
        "Authorization: Bearer {$jwt}",
    ]);
    curl_setopt($chProf, CURLOPT_TIMEOUT, 6);
    $profRes = curl_exec($chProf);
    $profCode = curl_getinfo($chProf, CURLINFO_HTTP_CODE);
    curl_close($chProf);

    if ($profCode < 200 || $profCode >= 300 || !$profRes) {
        return null;
    }
    $profs = json_decode($profRes, true);
    if (!empty($profs[0]) && ($profs[0]['role'] ?? '') === 'admin' && !empty($profs[0]['is_active'])) {
        return ['user' => $user, 'jwt' => $jwt];
    }
    return null;
}

$caller = verifyAdminCaller(getAuthorizationHeader(), $supabaseUrl, $anonKey);
if (!$caller) {
    http_response_code(401);
    echo json_encode(['error' => 'Admin authorization required.']);
    exit;
}

$body = json_decode(file_get_contents('php://input'), true);
$username = strtolower(trim($body['username'] ?? ''));
$password = (string)($body['password'] ?? '');

if (empty($username) || strlen($password) < 6 || strlen($password) > 128) {
    http_response_code(400);
    echo json_encode(['error' => 'Username and password (6-128 characters) are required.']);
    exit;
}

$cleanUsername = substr(preg_replace('/[^a-z0-9_.-]/', '', $username), 0, 64);
if (empty($cleanUsername)) {
    http_response_code(400);
    echo json_encode(['error' => 'Valid alphanumeric username is required.']);
    exit;
}
$email = "{$cleanUsername}@usher.conference.com";

$ch = curl_init("{$supabaseUrl}/auth/v1/signup");
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_POST, true);
curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode([
    'email' => $email,
    'password' => $password,
    'data' => ['role' => 'usher', 'username' => $cleanUsername],
]));
curl_setopt($ch, CURLOPT_HTTPHEADER, [
    'Content-Type: application/json',
    "apikey: {$anonKey}"
]);
$response = curl_exec($ch);
$httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);

$json = json_decode($response, true);
if ($httpCode >= 200 && $httpCode < 300) {
    $userObj = $json['user'] ?? $json;
    $userId = $userObj['id'] ?? null;
    if (isset($userObj['identities']) && is_array($userObj['identities']) && count($userObj['identities']) === 0) {
        http_response_code(409);
        echo json_encode(['error' => "Usher \"{$cleanUsername}\" already exists in authentication.", 'already_exists' => true]);
        exit;
    }
    echo json_encode(['ok' => true, 'user_id' => $userId]);
} else {
    http_response_code($httpCode ?: 400);
    echo json_encode(['error' => $json['msg'] ?? $json['error_description'] ?? 'Registration failed']);
}
