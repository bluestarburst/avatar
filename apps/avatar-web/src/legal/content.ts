/** Public legal and support text. Keep it true to the code and to PrivacyInfo.xcprivacy. */
export const CONTACT_EMAIL='support@openrtc.app';
export const OPERATOR_ADDRESS='Aether Cloud LLC, 5900 Balcones Drive Ste 100, Austin, TX 78731, US';
export const EFFECTIVE_DATE='December 30, 2026';
export type LegalSection={title:string;paragraphs?:string[];items?:string[]};
export type LegalPageId='privacy'|'terms'|'support';
export type LegalPageContent={eyebrow:string;title:string;intro:string;dated:boolean;sections:LegalSection[]};

const privacy:LegalSection[]=[
 {title:'The short version',items:[
  'Avatar runs on computers you own. Your phone and browser connect to them.',
  'Your conversations, memory and files are stored on your own signed-in devices. We do not keep a copy on our servers.',
  'We hold a small account record so you can sign in and your devices can find each other.',
  'If you connect a cloud AI provider, your computer sends your requests to that provider, under your own account with them.',
  'No ads, no tracking, no sale of personal information, and no training of AI models on your content.',
 ]},
 {title:'What we collect',paragraphs:['We collect only what the account and device connection need:'],items:[
  'Account details: your email address, an account ID and, if Google or Apple provides one, your name. If you sign up by email, Firebase Authentication handles your password. We never see it in readable form.',
  'Device records: an ID, name and type (such as iOS or Windows) for each device you sign in on, when it last connected, and whether you removed it.',
  'Service counters: your plan and how often your devices request a connection, which we use to enforce limits and prevent abuse.',
  'Connection data: OpenRTC, which connects your devices, processes device identifiers, network addresses and connection times. Our hosting providers also create ordinary server logs.',
  'Support messages: whatever you choose to send us.',
 ]},
 {title:'What stays on your devices',paragraphs:[
  'Messages, replies, reports, memory, profiles and settings are stored on the devices signed in to your account and sync between them over encrypted connections. When a direct connection is not possible, encrypted traffic can pass through a relay, which cannot read it.',
  'Provider API keys are encrypted separately for each of your devices before they sync.',
 ]},
 {title:'Microphone and voice',paragraphs:[
  'Avatar uses the microphone only when you dictate a message or start a call, and only after you allow it. On iPhone and iPad, dictation is transcribed on the device. During a call, audio goes over an encrypted connection to the computer you selected, which transcribes it. We do not receive your audio.',
  'You can turn microphone access off at any time in the Settings app.',
 ]},
 {title:'AI models and other companies',paragraphs:[
  'You choose which AI model answers. With a local model, your requests are processed on your own computer.',
  'With a cloud model, your computer sends that provider your messages and the context needed to answer. Context can include earlier messages, memory, file contents, and results from tools you use. The provider handles that data under its own terms and privacy policy. Providers are off until you connect one, and you can disconnect them in the desktop app. The iPhone and iPad app asks for your permission before you can use it with an AI model, and you can withdraw that permission under Settings → Account.',
  'Tools and services you ask Avatar to use, such as websites or messaging accounts, receive the information needed for that task.',
 ]},
 {title:'Service providers we use',items:[
  'Google Firebase and Google Cloud: sign-in, the account record and server functions.',
  'Google and Apple: sign-in, if you choose those options.',
  'OpenRTC: device discovery and encrypted connections.',
  'Cloudflare: hosting this website. The website also loads its font from Google Fonts and release information from GitHub.',
  'Hugging Face and GitHub: optional voice and AI model downloads. They receive your network address when you download a file, but not your conversations.',
 ],paragraphs:['We may also disclose information if the law requires it, or to protect people or the service from harm.']},
 {title:'How long we keep it, and deleting it',paragraphs:[
  'We keep your account and device records while your account is open. You can delete your account in the app under Settings → Account → Delete account. That removes your sign-in account.',
  `The separate device and service-counter record is not removed automatically. Email ${CONTACT_EMAIL} from your account address and we will delete it within 30 days, unless the law requires us to keep something. Server logs expire on our providers’ normal schedules.`,
  'Deleting your account does not erase conversations already stored on your own devices. To remove those, delete the app from your phone or tablet, and the Avatar app and its data from each computer.',
 ]},
 {title:'Your choices and rights',paragraphs:[
  `You can ask for a copy of the personal information we hold, or ask us to correct or delete it. Depending on where you live, you may have more rights, including the right to complain to a data protection authority. Email ${CONTACT_EMAIL}. We may need to confirm that the account is yours.`,
 ]},
 {title:'Security',paragraphs:['Device connections are encrypted, history entries are signed by the device that wrote them, and device keys are kept in the system’s secure credential storage. No system is perfectly secure, so protect your devices with a passcode and remove any you no longer use.']},
 {title:'Children',paragraphs:['Avatar is not directed to children under 13, and we do not knowingly collect their personal information. If you believe a child has given us information, contact us and we will delete it.']},
 {title:'Where data is processed',paragraphs:['We and our service providers process account information in the United States and other countries, whose privacy laws may differ from yours.']},
 {title:'Changes',paragraphs:['If we change this policy, we will update this page and its date. We will give notice in the app or by email before a material change takes effect.']},
 {title:'Contact',paragraphs:[`Avatar is provided by ${OPERATOR_ADDRESS}. Send privacy questions to ${CONTACT_EMAIL}.`]},
];

const terms:LegalSection[]=[
 {title:'1. These terms',paragraphs:['These terms are an agreement between you and Aether Cloud LLC (“we”) covering the Avatar apps, website and account service. By using Avatar, you accept them. If you do not agree, do not use Avatar. You must be at least 13, and old enough to agree to these terms where you live or have a parent or guardian agree for you.']},
 {title:'2. What Avatar does',paragraphs:['Avatar is a personal AI assistant that runs on your own computers. The phone, tablet and web apps are controllers for it, and need at least one of your computers to be running the Avatar desktop app. Some features depend on your hardware, your network, or services from other companies.']},
 {title:'3. Your account and devices',paragraphs:['Keep your sign-in details and devices secure. Anyone who can use a device signed in to your account may be able to read your conversations and control Avatar. Only connect computers you own or have permission to control, and remove devices you no longer use.']},
 {title:'4. AI output and actions',paragraphs:[
  'AI can be wrong, incomplete or out of date. Check anything important before you rely on it. Avatar does not provide medical, legal, financial or other professional advice, and must not be used for emergencies.',
  'Avatar can run commands, change files and use services on your computers. You are responsible for the instructions, permissions and approvals you give it. Read approval requests carefully and keep backups of important data.',
 ]},
 {title:'5. Acceptable use',paragraphs:['Do not use Avatar to:'],items:[
  'break the law or violate other people’s rights;',
  'harass, threaten, exploit or deceive people, or create sexual content involving minors;',
  'gain access to systems, accounts or data without permission, or distribute malware;',
  'disrupt the service, get around its limits, or misuse another person’s account.',
 ]},
 {title:'6. Your content',paragraphs:['You keep all rights you have in your content. You give us permission only to transmit and handle it as needed to run the service. We do not use your conversations to train AI models. You are responsible for having the right to use the content you give Avatar.']},
 {title:'7. Other companies’ services',paragraphs:['AI providers, models and other services you connect have their own terms and may charge you. We do not control them and are not responsible for them.']},
 {title:'8. Our software',paragraphs:['We give you a personal, non-exclusive, non-transferable and revocable license to use Avatar under these terms. Avatar includes open-source software, which is covered by its own licenses.']},
 {title:'9. Price and changes',paragraphs:['The iPhone and iPad app is free and has no in-app purchases. We may change, limit or end features. If we introduce paid features, we will show you the price and ask for your agreement before charging you.']},
 {title:'10. Ending use',paragraphs:['You can stop using Avatar or delete your account at any time. We may suspend or end access if you break these terms, create a security risk or if the law requires it. Sections that should continue after the agreement ends will do so.']},
 {title:'11. No warranty',paragraphs:['To the fullest extent the law allows, Avatar is provided “as is” and “as available”, without warranties of any kind, including merchantability, fitness for a particular purpose and non-infringement.']},
 {title:'12. Limit of liability',paragraphs:['To the fullest extent the law allows, we are not liable for indirect, incidental, special, consequential or punitive damages, or for lost profits or data. Our total liability for claims about Avatar is limited to the greater of what you paid us for it in the 12 months before the claim or 100 US dollars. Some places do not allow these limits, so they may not apply to you. Nothing here limits rights the law does not let you give up.']},
 {title:'13. Apple App Store',paragraphs:[
  'If you got Avatar from Apple’s App Store, these terms are between you and us, not Apple. We, not Apple, are responsible for the app and its content.',
  'Your license is limited to using the app on Apple-branded products that you own or control, as the Apple Media Services usage rules permit. Other accounts linked to yours through Family Sharing or volume purchasing may also use it.',
  'Apple has no obligation to provide maintenance or support. If the app fails to meet a warranty that applies, you can notify Apple and Apple will refund any price you paid for it. To the fullest extent the law allows, Apple has no other warranty obligation.',
  'We, not Apple, are responsible for addressing claims about the app, including product liability, legal or regulatory compliance, consumer protection, privacy and intellectual property claims.',
  'You confirm that you are not in a country under a US government embargo or designated as supporting terrorism, and are not on a US government list of prohibited or restricted parties.',
  'Apple and its subsidiaries are third-party beneficiaries of these terms and may enforce them against you.',
 ]},
 {title:'14. Governing law',paragraphs:['These terms and any dispute about Avatar are governed by the laws of the State of Texas, without regard to conflict-of-law rules, except where consumer protection laws where you live require your local law to apply. Unless your local law gives you the right to bring a claim in your own courts, claims must be brought in the state or federal courts located in Travis County, Texas.']},
 {title:'15. Changes to these terms',paragraphs:['We may update these terms. We will change the date on this page and give reasonable notice of material changes. If you keep using Avatar after they take effect, you accept them.']},
 {title:'16. Contact',paragraphs:[`Avatar is provided by ${OPERATOR_ADDRESS}. Send questions, complaints or claims about Avatar or these terms to ${CONTACT_EMAIL}.`]},
];

const support:LegalSection[]=[
 {title:'Contact us',paragraphs:[`Email ${CONTACT_EMAIL}, or write to ${OPERATOR_ADDRESS}. Tell us which device you are using, its system version, the Avatar version, and what happened. Please do not send passwords or API keys.`]},
 {title:'Get started',items:[
  'Install Avatar on a Mac with Apple silicon or a Windows PC from avatar.openrtc.app, and finish setup there.',
  'Sign in on that computer.',
  'Open Avatar on your iPhone or iPad and sign in with the same account. Your computer appears on its own.',
 ]},
 {title:'My phone cannot find my computer',items:[
  'Check that the computer is awake, online and running Avatar.',
  'Check that both devices use the same account, in Settings → Account.',
  'Open Settings → Devices on the phone to see which computers are online.',
 ]},
 {title:'Voice does not work',items:[
  'Allow the microphone for Avatar in the iPhone or iPad Settings app.',
  'Dictation downloads a small speech model the first time. Connect to Wi-Fi and leave Avatar open until it finishes.',
  'Calls need your computer to be online, because it does the listening and answering.',
 ]},
 {title:'Report a reply',paragraphs:[`If Avatar produces something harmful or offensive, email ${CONTACT_EMAIL} with a description, or a copy if you are comfortable sharing it. Include the name of the AI model that answered.`]},
 {title:'Delete your account',paragraphs:[`In the app, open Settings → Account → Delete account. If you are asked to sign in again, do so and repeat the step. To have your remaining device record deleted as well, email ${CONTACT_EMAIL} from your account address.`]},
];

export const legalPages:Record<LegalPageId,LegalPageContent>={
 privacy:{eyebrow:'Privacy',title:'Privacy Policy',intro:'This policy explains what Avatar and avatar.openrtc.app collect, what stays on your devices, and the choices you have.',dated:true,sections:privacy},
 terms:{eyebrow:'Legal',title:'Terms of Service',intro:'The rules for using Avatar.',dated:true,sections:terms},
 support:{eyebrow:'Support',title:'Avatar Support',intro:'Set up Avatar, fix common problems, or get in touch.',dated:false,sections:support},
};
