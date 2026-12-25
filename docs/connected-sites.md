# Sites that show partners their earnings

A partner with several programs can see them in one place at
[partnerkit.net](https://partnerkit.net), without a token from each. To let
your partners connect yours, name the site in `program.config.ts`:

```ts
connect: ["https://partnerkit.net"],
```

The site can then ask a partner, by email address, to show their earnings.
Your program emails that partner a link, and nothing is readable until they
approve it there. After that the site reads that partner's totals and nothing
else. Partners see and disconnect their sites on the portal's Account page,
which also links them to each named site to start from there.

A site can also ask to read a partner's results by
[campaign](campaigns.md): each campaign's name and code, with its clicks, new
customers, sales and earnings. The email and the approval page say so, and a
partner who approved totals only is asked again before a site reads more.

Name only sites you trust to ask: a named site can have your program send a
partner a few approval emails a day. Leave `connect` out and no site can ask.
