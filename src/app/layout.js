import "./globals.css";

export const metadata = {
  title: "Payment Reconciliation",
  description: "Prove every order was paid, every rupee reached the bank, and find the ones that did not.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-slate-100 font-sans text-slate-900 antialiased">
        {children}
      </body>
    </html>
  );
}
