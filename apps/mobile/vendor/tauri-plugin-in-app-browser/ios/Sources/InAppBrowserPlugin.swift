import SwiftRs
import Tauri
import UIKit
import WebKit
import SafariServices
import AuthenticationServices
import CryptoKit
import Security

class OpenSafariArgs: Decodable {
    let url: String
    let entersReaderIfAvailable: Bool?
    let barCollapsingEnabled: Bool?
    let preferredControlTintColor: String?
    let preferredBarTintColor: String?
    let modalPresentationStyle: String?
    let modalTransitionStyle: String?
    let modalPresentationCapturesStatusBarAppearance: Bool?
}

class CloseSafariArgs: Decodable {
    let id: Int
}

class OpenAuthSessionArgs: Decodable {
    let url: String?
    let callbackScheme: String?
    let prefersEphemeral: Bool?
    let provider: String?
}

private final class AuthSessionPresentationContext: NSObject,
    ASWebAuthenticationPresentationContextProviding,
    ASAuthorizationControllerPresentationContextProviding {
    private let window: UIWindow

    init(window: UIWindow) {
        self.window = window
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        window
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        window
    }
}

private struct GoogleTokenResponse: Decodable {
    let accessToken: String?
    let idToken: String?

    enum CodingKeys: String, CodingKey {
        case accessToken = "access_token"
        case idToken = "id_token"
    }
}

private final class AppleAuthorizationDelegate: NSObject, ASAuthorizationControllerDelegate {
    let rawNonce: String
    let completion: (Result<[String: Any], Error>) -> Void

    init(rawNonce: String, completion: @escaping (Result<[String: Any], Error>) -> Void) {
        self.rawNonce = rawNonce
        self.completion = completion
    }

    func authorizationController(
        controller: ASAuthorizationController,
        didCompleteWithAuthorization authorization: ASAuthorization
    ) {
        guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
              let tokenData = credential.identityToken,
              let idToken = String(data: tokenData, encoding: .utf8),
              !idToken.isEmpty else {
            completion(.failure(NSError(
                domain: "PlutoniumNativeAuth",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Apple did not return an identity token"]
            )))
            return
        }

        var response: [String: Any] = [
            "provider": "apple",
            "idToken": idToken,
            "nonce": rawNonce,
        ]
        if let email = credential.email, !email.isEmpty {
            response["email"] = email
        }
        if let fullName = credential.fullName {
            let displayName = PersonNameComponentsFormatter().string(from: fullName)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !displayName.isEmpty {
                response["displayName"] = displayName
            }
        }
        completion(.success(response))
    }

    func authorizationController(
        controller: ASAuthorizationController,
        didCompleteWithError error: Error
    ) {
        completion(.failure(error))
    }
}

class SafariDelegate: NSObject, SFSafariViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    weak var plugin: InAppBrowserPlugin?
    let safariId: Int

    init(plugin: InAppBrowserPlugin, safariId: Int) {
        self.plugin = plugin
        self.safariId = safariId
    }

    func safariViewControllerDidFinish(_ controller: SFSafariViewController) {
        plugin?.removeSafariController(for: safariId)
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        plugin?.removeSafariController(for: safariId)
    }

}

class InAppBrowserPlugin: Plugin {
    private var safariControllers: [Int: (controller: SFSafariViewController, delegate: SafariDelegate)] = [:]
    private var safariIdCounter: Int = 0
    private var authSession: ASWebAuthenticationSession?
    private var authSessionPresentationContext: AuthSessionPresentationContext?
    private var appleAuthorizationController: ASAuthorizationController?
    private var appleAuthorizationDelegate: AppleAuthorizationDelegate?

    private func randomURLSafeString(byteCount: Int) throws -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        guard status == errSecSuccess else {
            throw NSError(
                domain: "PlutoniumNativeAuth",
                code: Int(status),
                userInfo: [NSLocalizedDescriptionKey: "Secure random generation failed"]
            )
        }
        return Data(bytes)
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private func sha256Base64URL(_ value: String) -> String {
        let digest = SHA256.hash(data: Data(value.utf8))
        return Data(digest)
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private func sha256Hex(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
    }

    private func formBody(_ values: [String: String]) -> Data? {
        var components = URLComponents()
        components.queryItems = values.map { URLQueryItem(name: $0.key, value: $0.value) }
        return components.percentEncodedQuery?.data(using: .utf8)
    }

    private func startNativeGoogleAuth(_ invoke: Invoke, window: UIWindow) {
        guard self.authSession == nil, self.appleAuthorizationController == nil else {
            invoke.reject("AUTH_SESSION_IN_PROGRESS")
            return
        }
        guard let clientId = Bundle.main.object(forInfoDictionaryKey: "GIDClientID") as? String,
              clientId.hasSuffix(".apps.googleusercontent.com") else {
            invoke.reject("AUTH_SESSION_GOOGLE_CONFIG_MISSING")
            return
        }
        let clientIdentifier = String(clientId.dropLast(".apps.googleusercontent.com".count))
        let callbackScheme = "com.googleusercontent.apps.\(clientIdentifier)"

        do {
            let state = try randomURLSafeString(byteCount: 32)
            let verifier = try randomURLSafeString(byteCount: 64)
            let redirectUri = "\(callbackScheme):/oauth2callback"
            var components = URLComponents(string: "https://accounts.google.com/o/oauth2/v2/auth")
            components?.queryItems = [
                URLQueryItem(name: "client_id", value: clientId),
                URLQueryItem(name: "redirect_uri", value: redirectUri),
                URLQueryItem(name: "response_type", value: "code"),
                URLQueryItem(name: "scope", value: "openid email profile"),
                URLQueryItem(name: "state", value: state),
                URLQueryItem(name: "code_challenge", value: sha256Base64URL(verifier)),
                URLQueryItem(name: "code_challenge_method", value: "S256"),
                URLQueryItem(name: "prompt", value: "select_account"),
            ]
            guard let authUrl = components?.url else {
                invoke.reject("AUTH_SESSION_GOOGLE_URL_FAILED")
                return
            }

            let context = AuthSessionPresentationContext(window: window)
            let session = ASWebAuthenticationSession(
                url: authUrl,
                callbackURLScheme: callbackScheme
            ) { [weak self] callbackUrl, error in
                guard let self else { return }
                self.authSession = nil
                self.authSessionPresentationContext = nil

                if let authError = error as? ASWebAuthenticationSessionError,
                   authError.code == .canceledLogin {
                    invoke.reject("AUTH_SESSION_CANCELLED")
                    return
                }
                guard error == nil, let callbackUrl,
                      callbackUrl.scheme == callbackScheme,
                      callbackUrl.path == "/oauth2callback",
                      let callback = URLComponents(url: callbackUrl, resolvingAgainstBaseURL: false) else {
                    invoke.reject("AUTH_SESSION_GOOGLE_CALLBACK_FAILED")
                    return
                }
                var callbackValues: [String: String] = [:]
                for item in callback.queryItems ?? [] {
                    if let value = item.value, callbackValues[item.name] == nil {
                        callbackValues[item.name] = value
                    }
                }
                if let providerError = callbackValues["error"] {
                    invoke.reject(providerError == "access_denied"
                        ? "AUTH_SESSION_CANCELLED"
                        : "AUTH_SESSION_GOOGLE_DENIED")
                    return
                }
                guard callbackValues["state"] == state,
                      let code = callbackValues["code"],
                      !code.isEmpty else {
                    invoke.reject("AUTH_SESSION_GOOGLE_STATE_INVALID")
                    return
                }

                var request = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!)
                request.httpMethod = "POST"
                request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
                request.httpBody = self.formBody([
                    "client_id": clientId,
                    "code": code,
                    "code_verifier": verifier,
                    "grant_type": "authorization_code",
                    "redirect_uri": redirectUri,
                ])
                URLSession.shared.dataTask(with: request) { data, response, requestError in
                    guard requestError == nil,
                          let httpResponse = response as? HTTPURLResponse,
                          (200..<300).contains(httpResponse.statusCode),
                          let data,
                          let token = try? JSONDecoder().decode(GoogleTokenResponse.self, from: data),
                          let idToken = token.idToken,
                          !idToken.isEmpty else {
                        DispatchQueue.main.async {
                            invoke.reject("AUTH_SESSION_GOOGLE_TOKEN_EXCHANGE_FAILED")
                        }
                        return
                    }
                    var result: [String: Any] = [
                        "provider": "google",
                        "idToken": idToken,
                    ]
                    if let accessToken = token.accessToken, !accessToken.isEmpty {
                        result["accessToken"] = accessToken
                    }
                    DispatchQueue.main.async {
                        invoke.resolve(result)
                    }
                }.resume()
            }
            session.prefersEphemeralWebBrowserSession = false
            session.presentationContextProvider = context
            self.authSessionPresentationContext = context
            self.authSession = session
            guard session.start() else {
                self.authSession = nil
                self.authSessionPresentationContext = nil
                invoke.reject("AUTH_SESSION_START_FAILED")
                return
            }
        } catch {
            invoke.reject("AUTH_SESSION_GOOGLE_SETUP_FAILED")
        }
    }

    private func startNativeAppleAuth(_ invoke: Invoke, window: UIWindow) {
        guard self.authSession == nil, self.appleAuthorizationController == nil else {
            invoke.reject("AUTH_SESSION_IN_PROGRESS")
            return
        }

        do {
            let rawNonce = try randomURLSafeString(byteCount: 32)
            let request = ASAuthorizationAppleIDProvider().createRequest()
            request.requestedScopes = [.fullName, .email]
            request.nonce = sha256Hex(rawNonce)

            let context = AuthSessionPresentationContext(window: window)
            let delegate = AppleAuthorizationDelegate(rawNonce: rawNonce) { [weak self] result in
                guard let self else { return }
                self.appleAuthorizationController = nil
                self.appleAuthorizationDelegate = nil
                self.authSessionPresentationContext = nil
                switch result {
                case .success(let payload):
                    invoke.resolve(payload)
                case .failure(let error):
                    if let authorizationError = error as? ASAuthorizationError,
                       authorizationError.code == .canceled {
                        invoke.reject("AUTH_SESSION_CANCELLED")
                    } else {
                        invoke.reject("AUTH_SESSION_APPLE_FAILED")
                    }
                }
            }
            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = delegate
            controller.presentationContextProvider = context
            self.authSessionPresentationContext = context
            self.appleAuthorizationDelegate = delegate
            self.appleAuthorizationController = controller
            controller.performRequests()
        } catch {
            invoke.reject("AUTH_SESSION_APPLE_SETUP_FAILED")
        }
    }
    private func topViewController(from root: UIViewController?) -> UIViewController? {
        if let navigationController = root as? UINavigationController {
            return topViewController(from: navigationController.visibleViewController)
        }

        if let tabBarController = root as? UITabBarController {
            return topViewController(from: tabBarController.selectedViewController)
        }

        if let presented = root?.presentedViewController {
            return topViewController(from: presented)
        }

        return root
    }

    private func currentViewController() -> UIViewController? {
        let rootViewController = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap { $0.windows }
            .first(where: \.isKeyWindow)?
            .rootViewController ?? UIApplication.shared.keyWindow?.rootViewController

        return topViewController(from: rootViewController)
    }

    // Helper to remove controller from map
    func removeSafariController(for id: Int) {
        safariControllers[id] = nil
        trigger("safari_closed", data: ["id": id])
    }

    @objc public func open_auth_session(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(OpenAuthSessionArgs.self)

        DispatchQueue.main.async {
            guard let window = UIApplication.shared.connectedScenes
                .compactMap({ $0 as? UIWindowScene })
                .flatMap({ $0.windows })
                .first(where: \.isKeyWindow) else {
                invoke.reject("AUTH_SESSION_NO_PRESENTATION_WINDOW")
                return
            }

            if args.provider == "google" {
                self.startNativeGoogleAuth(invoke, window: window)
                return
            }
            if args.provider == "apple" {
                self.startNativeAppleAuth(invoke, window: window)
                return
            }
            guard self.authSession == nil else {
                invoke.reject("AUTH_SESSION_IN_PROGRESS")
                return
            }
            guard let rawUrl = args.url, let url = URL(string: rawUrl) else {
                invoke.reject("AUTH_SESSION_INVALID_URL")
                return
            }
            guard let callbackScheme = args.callbackScheme, !callbackScheme.isEmpty else {
                invoke.reject("AUTH_SESSION_INVALID_CALLBACK_SCHEME")
                return
            }

            let context = AuthSessionPresentationContext(window: window)
            let session = ASWebAuthenticationSession(
                url: url,
                callbackURLScheme: callbackScheme
            ) { [weak self] callbackUrl, error in
                guard let self else { return }
                self.authSession = nil
                self.authSessionPresentationContext = nil

                if let callbackUrl {
                    invoke.resolve(["callbackUrl": callbackUrl.absoluteString])
                    return
                }

                if let authError = error as? ASWebAuthenticationSessionError,
                   authError.code == .canceledLogin {
                    invoke.reject("AUTH_SESSION_CANCELLED")
                    return
                }

                invoke.reject("AUTH_SESSION_FAILED: \(error?.localizedDescription ?? "missing callback URL")")
            }

            session.prefersEphemeralWebBrowserSession = args.prefersEphemeral ?? false
            session.presentationContextProvider = context
            self.authSessionPresentationContext = context
            self.authSession = session

            guard session.start() else {
                self.authSession = nil
                self.authSessionPresentationContext = nil
                invoke.reject("AUTH_SESSION_START_FAILED")
                return
            }
        }
    }

    @objc public func open_safari(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(OpenSafariArgs.self)

        guard let url = URL(string: args.url) else {
            invoke.reject("Invalid URL")
            return
        }

        DispatchQueue.main.async {
            guard let viewController = self.currentViewController() else {
                invoke.reject("No view controller found")
                return
            }

            let configuration = SFSafariViewController.Configuration()
            configuration.entersReaderIfAvailable = args.entersReaderIfAvailable ?? false
            configuration.barCollapsingEnabled = args.barCollapsingEnabled ?? false

            let safariViewController = SFSafariViewController(url: url, configuration: configuration)

            if let colorHex = args.preferredControlTintColor {
                guard let color = UIColor(hex: colorHex) else {
                    invoke.reject("Unknown preferredControlTintColor: \(colorHex)")
                    return
                }
                safariViewController.preferredControlTintColor = color
            } else {
                safariViewController.preferredControlTintColor = .systemBlue
            }

            if let barColorHex = args.preferredBarTintColor {
                guard let barColor = UIColor(hex: barColorHex) else {
                    invoke.reject("Unknown preferredBarTintColor: \(barColorHex)")
                    return
                }
                safariViewController.preferredBarTintColor = barColor
            }

            if let styleString = args.modalPresentationStyle {
                guard let style = UIModalPresentationStyleFromString(styleString) else {
                    invoke.reject("Unknown modalPresentationStyle: \(styleString)")
                    return
                }
                safariViewController.modalPresentationStyle = style
            } else {
                safariViewController.modalPresentationStyle = .automatic
            }

            if let transitionString = args.modalTransitionStyle {
                guard let transition = UIModalTransitionStyleFromString(transitionString) else {
                    invoke.reject("Unknown modalTransitionStyle: \(transitionString)")
                    return
                }
                safariViewController.modalTransitionStyle = transition
            } else {
                safariViewController.modalTransitionStyle = .coverVertical
            }

            if let captures = args.modalPresentationCapturesStatusBarAppearance {
                safariViewController.modalPresentationCapturesStatusBarAppearance = captures
            } else {
                safariViewController.modalPresentationCapturesStatusBarAppearance = true
            }

            self.safariIdCounter += 1
            let safariId = self.safariIdCounter
            let delegate = SafariDelegate(plugin: self, safariId: safariId)
            safariViewController.delegate = delegate
            safariViewController.presentationController?.delegate = delegate
            self.safariControllers[safariId] = (controller: safariViewController, delegate: delegate)

            viewController.present(safariViewController, animated: true, completion: nil)
            invoke.resolve(["id": safariId])
        }
    }

    @objc public func close_safari(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(CloseSafariArgs.self)
        guard let (controller, _) = safariControllers[args.id] else {
            invoke.reject("No SafariViewController found for id \(args.id)")
            return
        }
        DispatchQueue.main.async {
            controller.dismiss(animated: true) {
                self.removeSafariController(for: args.id)
                invoke.resolve([:])
            }
        }
    }
}

// Helper functions to convert string to enum values
func UIModalPresentationStyleFromString(_ string: String) -> UIModalPresentationStyle? {
    switch string {
    case "fullScreen": return .fullScreen
    case "pageSheet": return .pageSheet
    case "formSheet": return .formSheet
    case "currentContext": return .currentContext
    case "custom": return .custom
    case "overFullScreen": return .overFullScreen
    case "overCurrentContext": return .overCurrentContext
    case "popover": return .popover
    case "none": return .none
    case "automatic": return .automatic
    default: return nil
    }
}

func UIModalTransitionStyleFromString(_ string: String) -> UIModalTransitionStyle? {
    switch string {
    case "coverVertical": return .coverVertical
    case "flipHorizontal": return .flipHorizontal
    case "crossDissolve": return .crossDissolve
    case "partialCurl": return .partialCurl
    default: return nil
    }
}

@_cdecl("init_plugin_in_app_browser")
func initPlugin() -> Plugin {
    return InAppBrowserPlugin()
}

// https://www.hackingwithswift.com/example-code/uicolor/how-to-convert-a-hex-color-to-a-uicolor
extension UIColor {
    public convenience init?(hex: String) {
        let r, g, b, a: CGFloat

        if hex.hasPrefix("#") {
            let start = hex.index(hex.startIndex, offsetBy: 1)
            let hexColor = String(hex[start...])

            if hexColor.count == 8 {
                let scanner = Scanner(string: hexColor)
                var hexNumber: UInt64 = 0

                if scanner.scanHexInt64(&hexNumber) {
                    r = CGFloat((hexNumber & 0xff000000) >> 24) / 255
                    g = CGFloat((hexNumber & 0x00ff0000) >> 16) / 255
                    b = CGFloat((hexNumber & 0x0000ff00) >> 8) / 255
                    a = CGFloat(hexNumber & 0x000000ff) / 255

                    self.init(red: r, green: g, blue: b, alpha: a)
                    return
                }
            }
        }

        return nil
    }
}
